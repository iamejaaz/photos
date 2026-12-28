import hashlib
import tempfile
from contextlib import contextmanager, suppress
from pathlib import Path

import frappe
from frappe.rate_limiter import rate_limit
from redis.exceptions import LockError
from photos import drive
from photos.api.albums import ALBUM, _broadcast, _require, _require_plaintext_upload
from photos.utils.formats import MAX_PIXELS
from photos.utils.library import claim_import, release_import

MAX_SIZE = 100 * 1024 * 1024
GUEST_DAILY_LIMIT = 500
INLINE_PIXELS = 25_000_000
LARGE_WAIT_SECONDS = 20
LARGE_LOCK_SECONDS = 300
IMAGE = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif"}
VIDEO = {".mp4", ".mov", ".m4v"}


@frappe.whitelist(allow_guest=True, methods=["POST"])
@rate_limit(limit=60, seconds=60 * 60)
@rate_limit(key="album", ip_based=False, limit=300, seconds=60 * 60)
def upload(album: str, name: str | None = None):
    _require(album, "upload")
    owner = _require_plaintext_upload(album)
    upload = frappe.request.files.get("file")
    if not upload or not upload.filename:
        frappe.throw("Pick a photo or video.")
    suffix = Path(upload.filename).suffix.lower()
    content = upload.stream.read(MAX_SIZE + 1)
    if len(content) > MAX_SIZE:
        frappe.throw("That file is too large.")
    if not _looks_valid(content, suffix):
        frappe.throw("Only videos, and photos up to 120 megapixels, can be added.")
    source = f"album:{hashlib.sha1(content).hexdigest()}"
    if not claim_import(album, source):
        frappe.throw("This photo is already being added.")
    for finished in (frappe.db.after_commit, frappe.db.after_rollback):
        finished.add(lambda: release_import(album, source))
    if existing := _contributed(album, source):
        return existing

    guest = frappe.session.user == "Guest"
    added_by = (name or "").strip()[:80] if guest else None
    if guest and not added_by:
        frappe.throw("Tell us your name first.")
    if guest and _guest_uploads_today(album) >= GUEST_DAILY_LIMIT:
        frappe.throw("This album has had too many uploads today. Try again tomorrow.")
    if guest:
        try:
            stored = _store(content, Path(upload.filename).name, album, owner)
        finally:
            frappe.set_user("Guest")
    else:
        stored = _store(content, Path(upload.filename).name, album, frappe.session.user, owner)
    frappe.db.set_value("Photo Metadata", stored, "source", source, update_modified=False)
    frappe.get_doc(
        {"doctype": "Photo Album Item", "album": album, "file": stored, "added_by_name": added_by}
    ).insert(ignore_permissions=True)
    frappe.db.set_value(ALBUM, album, "modified", frappe.utils.now_datetime())
    _broadcast(album)
    return stored


def _contributed(album, source):
    found = frappe.db.sql_list(
        """
        select item.file from `tabPhoto Album Item` item
        join `tabPhoto Metadata` meta on meta.file = item.file
        join `tabDrive Node` node on node.name = item.file
        where item.album = %(album)s and meta.source = %(source)s and node.state = 'Active'
        limit 1
        for update
        """,
        {"album": album, "source": source},
    )
    return found[0] if found else None


def _store(content, file_name, album, owner, album_owner=None):
    from photos.utils.library import store_file
    from photos.utils.metadata import extract

    if frappe.session.user != owner:
        frappe.set_user(owner)
    folder = _upload_folder(album)
    with _one_large_at_a_time(content, Path(file_name).suffix.lower()):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / file_name
            path.write_bytes(content)
            name = store_file(path, owner, folder, album_owner=album_owner)
        frappe.flags.photos_album_upload = True
        try:
            extract(name)
        finally:
            frappe.flags.photos_album_upload = False
    return name


@contextmanager
def _one_large_at_a_time(content, suffix):
    if _pixels(content, suffix) <= INLINE_PIXELS:
        yield
        return
    lock = frappe.cache.lock(
        f"photos:collect-large:{frappe.local.site}",
        timeout=LARGE_LOCK_SECONDS,
        blocking_timeout=LARGE_WAIT_SECONDS,
    )
    if not lock.acquire():
        frappe.throw("The server is busy with other large photos. Try again in a minute.")
    try:
        yield
    finally:
        with suppress(LockError):
            lock.release()


def _pixels(content, suffix):
    from io import BytesIO

    if suffix in VIDEO:
        import av

        try:
            with av.open(BytesIO(content)) as container:
                return max((stream.width * stream.height for stream in container.streams.video), default=0)
        except Exception:
            return 0
    if suffix not in IMAGE:
        return 0

    from PIL import Image

    try:
        with Image.open(BytesIO(content)) as image:
            return image.width * image.height
    except Image.DecompressionBombError:
        return MAX_PIXELS + 1
    except Exception:
        return 0


def _guest_uploads_today(album):
    return frappe.db.count(
        "Photo Album Item",
        {"album": album, "added_by_name": ["is", "set"], "creation": [">=", frappe.utils.today()]},
    )


def _upload_folder(album):
    from photos.api.photos import get_upload_folder

    return drive.ensure_folder(get_upload_folder(), f"{frappe.db.get_value(ALBUM, album, 'title')} uploads")


def _looks_valid(content, suffix):
    if suffix in VIDEO:
        from io import BytesIO

        from frappe.storage.blob import sniff_mime

        return sniff_mime(BytesIO(content)).startswith("video/") and _pixels(content, suffix) <= MAX_PIXELS
    if suffix not in IMAGE:
        return False
    if suffix in {".heic", ".heif"}:
        return content[4:8] == b"ftyp" and _pixels(content, suffix) <= MAX_PIXELS
    from io import BytesIO

    from PIL import Image

    try:
        with Image.open(BytesIO(content)) as image:
            if image.width * image.height > MAX_PIXELS:
                return False
            image.verify()
    except Exception:
        return False
    return True
