import io
import json
import shutil
import tempfile
import time
import zipfile
from pathlib import Path, PurePosixPath

import frappe
from frappe.utils import add_to_date, now_datetime

from photos import drive
from photos.utils.permissions import can_access

MAX_JPEG = 100 * 1024 * 1024
ZIP_YEARS = (1980, 1, 1, 0, 0, 0), (2107, 12, 31, 23, 59, 58)
PROGRESS_SECONDS = 1
DOWNLOAD_TTL = 60 * 60
STORED = "photos-stored-exports"


STALE_SECONDS = 30 * 60
CANCEL_SECONDS = 24 * 60 * 60


class ExportCancelled(Exception):
    pass


def _exports_key(user):
    return f"photos-exports:{user}"


def track(user, export_id, **state):
    frappe.cache.hset(_exports_key(user), export_id, {**state, "updated": time.time()})


def running(user):
    exports = frappe.cache.hgetall(_exports_key(user)) or {}
    fresh = {}
    for export_id, state in exports.items():
        export_id = frappe.safe_decode(export_id)
        if time.time() - state.get("updated", 0) < STALE_SECONDS:
            fresh[export_id] = state
        else:
            frappe.cache.hdel(_exports_key(user), export_id)
    return fresh


def cancel(user, export_id):
    state = frappe.cache.hget(_exports_key(user), export_id) or {}
    if state.get("token"):
        frappe.cache.set_value(_cancel_key(state["token"]), 1, expires_in_sec=CANCEL_SECONDS)
    _finish(user, export_id)


def _cancel_key(token):
    return f"photos-export-cancelled:{token}"


def _cancelled(token):
    return bool(token and frappe.cache.get_value(_cancel_key(token)))


def build_export(user, files, title, by_album=None, export_id=None, token=None):
    frappe.set_user(user)
    try:
        if _cancelled(token):
            raise ExportCancelled
        url, file_name, skipped = _build(user, files, title, by_album, export_id, token)
    except ExportCancelled:
        return
    except Exception as error:
        frappe.log_error("Photos export failed")
        _finish(user, export_id)
        frappe.publish_realtime("photos-export-failed", {"id": export_id, "error": str(error)}, user=user)
        return
    _finish(user, export_id)
    frappe.publish_realtime(
        "photos-export-ready", {"id": export_id, "url": url, "title": file_name, "skipped": skipped}, user=user
    )


def _finish(user, export_id):
    if export_id:
        frappe.cache.hdel(_exports_key(user), export_id)


def _build(user, files, title, by_album, export_id=None, token=None):
    from frappe.storage.blob import put_blob
    from frappe.storage.url import signed_url_for_blob

    from photos.utils.library import safe_name

    file_name = f"{safe_name(title, 'Photos export')}.zip"
    by_album = by_album and safe_name(by_album, "Album")
    rows = frappe.db.sql(
        """
        select node.name, node.title, node.mime, node.size,
            coalesce(meta.taken_on, node.content_modified, node.creation) as taken,
            meta.latitude, meta.longitude, meta.description
        from `tabDrive Node` node left join `tabPhoto Metadata` meta on meta.file = node.name
        where node.name in %(files)s and node.state = 'Active' and node.kind = 'file'
        """,
        {"files": files or [""]},
        as_dict=True,
    )
    for row in rows:
        if not can_access(row.name, "read"):
            row.latitude = row.longitude = None
    with tempfile.TemporaryDirectory() as folder:
        target = Path(folder) / "export.zip"
        skipped = _write_zip(target, rows, user, by_album, export_id, file_name, token)
        with open(target, "rb") as handle:
            blob = put_blob(handle, is_private=True, filename=file_name)
    frappe.db.commit()
    url = signed_url_for_blob(blob, file_name, DOWNLOAD_TTL, as_attachment=True)
    frappe.cache.hset(STORED, blob.name, time.time())
    return url, file_name, skipped


def delete_expired():
    from frappe.storage.gc import delete_blob

    cutoff = add_to_date(now_datetime(), seconds=-DOWNLOAD_TTL)
    stats = {"bytes_delete_errors": 0}
    for name, stored in frappe.cache.hgetall(STORED).items():
        if time.time() - stored <= DOWNLOAD_TTL:
            continue
        name = frappe.safe_decode(name)
        blob = frappe.db.get_value("File Blob", name, ["name", "key", "driver", "is_private"], as_dict=True)
        if blob:
            delete_blob(blob, cutoff, frappe.logger("storage"), stats)
            frappe.db.commit()
        frappe.cache.hdel(STORED, name)


def _write_zip(target, rows, user, by_album, export_id, file_name, token=None):
    from photos.utils.library import safe_name

    used = set()
    albums = {}
    skipped = []
    shown = 0
    with zipfile.ZipFile(target, "w", zipfile.ZIP_STORED, allowZip64=True) as archive:
        for done, row in enumerate(rows):
            if time.monotonic() - shown > PROGRESS_SECONDS:
                shown = time.monotonic()
                if _cancelled(token):
                    raise ExportCancelled
                if export_id:
                    track(user, export_id, title=file_name, done=done, total=len(rows), token=token)
                frappe.publish_realtime(
                    "photos-export-progress",
                    {"id": export_id, "done": done, "total": len(rows)},
                    user=user,
                )
            folder_name = by_album or str(row.taken.year)
            arcname = _unique(f"{folder_name}/{safe_name(row.title, row.name)}", used)
            first, last = ZIP_YEARS
            info = zipfile.ZipInfo(arcname, date_time=min(max(row.taken.timetuple()[:6], first), last))
            try:
                if row.mime == "image/jpeg" and (row.size or 0) <= MAX_JPEG:
                    archive.writestr(info, with_metadata(drive.read_bytes(row.name, system=True), row))
                else:
                    with (
                        drive.local_copy(row.name, system=True) as path,
                        open(path, "rb") as source,
                        archive.open(info, "w", force_zip64=True) as entry,
                    ):
                        shutil.copyfileobj(source, entry, 1024 * 1024)
            except drive.DriveError:
                skipped.append(row.name)
                continue
            albums[row.name] = arcname
        if not by_album:
            archive.writestr("albums.json", json.dumps(_album_index(user, albums), indent=1))
    if skipped:
        frappe.log_error("Photos export left out files that could not be read", ", ".join(skipped))
    return len(skipped)


def with_metadata(data, row):
    import piexif

    try:
        exif = piexif.load(data)
    except Exception:
        exif = {"0th": {}, "Exif": {}, "GPS": {}, "1st": {}, "thumbnail": None}
    stamp = row.taken.strftime("%Y:%m:%d %H:%M:%S").encode()
    exif["0th"][piexif.ImageIFD.DateTime] = stamp
    exif["Exif"][piexif.ExifIFD.DateTimeOriginal] = stamp
    exif["Exif"][piexif.ExifIFD.DateTimeDigitized] = stamp
    if row.description:
        exif["0th"][piexif.ImageIFD.ImageDescription] = row.description.encode("utf-8")
    if row.latitude or row.longitude:
        exif["GPS"] = {
            piexif.GPSIFD.GPSLatitudeRef: b"N" if row.latitude >= 0 else b"S",
            piexif.GPSIFD.GPSLatitude: _rational(row.latitude),
            piexif.GPSIFD.GPSLongitudeRef: b"E" if row.longitude >= 0 else b"W",
            piexif.GPSIFD.GPSLongitude: _rational(row.longitude),
        }
    for _ in range(2):
        try:
            output = io.BytesIO()
            piexif.insert(piexif.dump(exif), data, output)
            return output.getvalue()
        except Exception:
            exif["Exif"].pop(piexif.ExifIFD.MakerNote, None)
            exif["1st"], exif["thumbnail"] = {}, None
    return data


def _rational(value):
    value = abs(value)
    degrees = int(value)
    minutes = int((value - degrees) * 60)
    seconds = round(((value - degrees) * 60 - minutes) * 60 * 100)
    return ((degrees, 1), (minutes, 1), (seconds, 100))


def _unique(arcname, used):
    path = PurePosixPath(arcname)
    candidate, number = arcname, 1
    while candidate.lower() in used:
        candidate = str(path.with_name(f"{path.stem} ({number}){path.suffix}"))
        number += 1
    used.add(candidate.lower())
    return candidate


def _album_index(user, paths):
    index = {}
    for album in frappe.get_all("Photo Album", filters={"owner": user}, fields=["name", "title"]):
        files = frappe.get_all("Photo Album Item", filters={"album": album.name}, pluck="file")
        index[album.title] = [paths[file] for file in files if file in paths]
    return {title: files for title, files in index.items() if files}
