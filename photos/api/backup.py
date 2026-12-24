import hashlib
import json
from contextlib import contextmanager

import frappe
from frappe.rate_limiter import rate_limit
from frappe.utils import cint
from pypika import Criterion

from photos import drive
from photos.utils.permissions import can_access

SOURCE = "device:{}"
SAVE_LOCK_SECONDS = 300


@contextmanager
def _saving():
    with frappe.cache.lock(
        f"photos:backup-save:{frappe.local.site}",
        timeout=SAVE_LOCK_SECONDS,
        blocking_timeout=SAVE_LOCK_SECONDS,
    ):
        frappe.db.commit()
        yield
        frappe.db.commit()


@frappe.whitelist(methods=["POST"])
def missing(hashes: list[str] | str):
    hashes = json.loads(hashes) if isinstance(hashes, str) else hashes
    hashes = [h.lower() for h in hashes if isinstance(h, str) and len(h) == 40][:2000]
    if not hashes:
        return []
    _fingerprint_recent_uploads(frappe.session.user)
    found = set(
        frappe.db.sql_list(
            """
            select meta.source from `tabPhoto Metadata` meta
            join `tabDrive Node` node on node.name = meta.file
            where node.root = %(root)s and node.state = 'Active' and meta.source in %(sources)s
            """,
            {"root": _root(), "sources": [SOURCE.format(h) for h in hashes]},
        )
    )
    return [h for h in hashes if SOURCE.format(h) not in found]


@frappe.whitelist(methods=["POST"])
def backed_up(files: list | str):
    files = json.loads(files) if isinstance(files, str) else files
    wanted = {}
    for index, entry in enumerate(files[:2000]):
        if isinstance(entry, list) and len(entry) == 2 and isinstance(entry[0], str) and cint(entry[1]) > 0:
            wanted.setdefault((entry[0], cint(entry[1])), []).append(index)
    if not wanted:
        return []
    Node = frappe.qb.DocType(drive.NODE)
    Metadata = frappe.qb.DocType("Photo Metadata")
    rows = (
        frappe.qb.from_(Node)
        .join(Metadata)
        .on(Metadata.file == Node.name)
        .select(Node.title, Node.size)
        .where(Node.root == _root())
        .where(Metadata.source.like(SOURCE.format("%")))
        .where(Node.title.isin(list({name for name, _size in wanted})))
        .run()
    )
    return sorted(index for row in rows for index in wanted.get((row[0], cint(row[1])), []))


RECENT_DAYS = 7
FINGERPRINT_LIMIT = 200


def _root(user=None):
    return drive.personal_root(user, create=False) or ""


def _fingerprint_recent_uploads(user):
    from photos.utils.metadata import extract

    Node = frappe.qb.DocType(drive.NODE)
    Metadata = frappe.qb.DocType("Photo Metadata")
    rows = (
        frappe.qb.from_(Node)
        .left_join(Metadata)
        .on(Metadata.file == Node.name)
        .select(Node.name, Metadata.name.as_("metadata"))
        .where(Node.root == _root(user))
        .where(Node.state == "Active")
        .where(Node.kind == "file")
        .where(Criterion.any([Node.mime.like(pattern) for pattern in drive.MEDIA_MIMES]))
        .where(Node.creation > frappe.utils.add_days(frappe.utils.now_datetime(), -RECENT_DAYS))
        .where(Metadata.source.isnull())
        .limit(FINGERPRINT_LIMIT)
        .run(as_dict=True)
    )
    for row in rows:
        digest = hashlib.sha1()
        try:
            with drive.local_copy(row.name) as path, path.open("rb") as stream:
                for block in iter(lambda: stream.read(1 << 20), b""):
                    digest.update(block)
        except drive.DriveError:
            continue
        try:
            with _saving():
                if not row.metadata:
                    extract(row.name)
                frappe.db.set_value(
                    "Photo Metadata",
                    row.name,
                    "source",
                    SOURCE.format(digest.hexdigest()),
                    update_modified=False,
                )
        except frappe.QueryDeadlockError, frappe.DuplicateEntryError:
            frappe.db.rollback()
        except Exception:
            frappe.db.rollback()
            frappe.log_error(f"Photos could not fingerprint {row.name}")


@frappe.whitelist(methods=["POST"])
def mark(file: str, sha1: str):
    root = frappe.db.get_value(drive.NODE, file, "root")
    if not root or root != _root() or not can_access(file, "write") or not drive.is_media(
        frappe.db.get_value(drive.NODE, file, "mime")
    ):
        frappe.throw("You can only mark your own uploads.", frappe.PermissionError)
    with _saving():
        _mark(file, sha1)


def _mark(file, sha1):
    from photos.utils.metadata import extract

    try:
        if not frappe.db.exists("Photo Metadata", file):
            extract(file)
    except frappe.QueryDeadlockError, frappe.DuplicateEntryError:
        frappe.db.rollback()
    except Exception:
        frappe.db.rollback()
        frappe.log_error(f"Photos could not read details of {file}")
    if not frappe.db.exists("Photo Metadata", file):
        frappe.get_doc(
            {
                "doctype": "Photo Metadata",
                "file": file,
                "taken_on": frappe.db.get_value(drive.NODE, file, "creation"),
                "date_from_file": 1,
            }
        ).insert(ignore_permissions=True, ignore_if_duplicate=True)
    frappe.db.set_value(
        "Photo Metadata", file, "source", SOURCE.format(sha1.lower()), update_modified=False
    )


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=20, seconds=60 * 60)
def device_token():
    from photos.api.native import SETTINGS, _usable_client, app_token, next_token_name

    caller = app_token() if frappe.session.user != "Guest" else None
    if not caller:
        raise frappe.PermissionError
    client = _usable_client(frappe.db.get_single_value(SETTINGS, "oauth_client"))
    if not client:
        frappe.throw("The mobile app is not set up on this site.")
    access_token, refresh_token = frappe.generate_hash(length=40), frappe.generate_hash(length=40)
    frappe.get_doc(
        {
            "doctype": "OAuth Bearer Token",
            "client": client,
            "user": frappe.session.user,
            "scopes": "all openid",
            "access_token": access_token,
            "refresh_token": refresh_token,
            "expires_in": 3600,
            "status": "Active",
        }
    ).insert(ignore_permissions=True, set_name=next_token_name(caller))
    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_in": 3600,
        "client_id": client,
    }


@frappe.whitelist(methods=["POST"])
def upload_folder():
    return drive.library_folder()
