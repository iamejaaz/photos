import base64
import binascii
import json
import mimetypes
import re

import frappe
from frappe.utils import cint
from suite import drive as storage
from werkzeug.wrappers import Response

from photos import drive
from photos.utils.privacy import impersonating

TITLE = re.compile(r"[a-f0-9]{64}\.penc")
MAX_PREVIEW = 512 * 1024


def _user():
    if frappe.session.user == "Guest" or impersonating():
        raise frappe.PermissionError
    return frappe.session.user


def _files():
    return {
        "root": drive.personal_root(_user(), create=False) or "",
        "kind": "file",
        "owner": _user(),
        "mime": "application/octet-stream",
        "state": "Active",
        "title": ["like", "%.penc"],
    }


@frappe.whitelist(methods=["POST"])
def status():
    user = _user()
    envelope = frappe.db.get_value("Photo Vault", {"user": user}, "envelope")
    if not envelope and frappe.db.exists(drive.NODE, _files()):
        frappe.throw("Encrypted files exist but their key record is missing. Restore the key record first.")
    return {"user": user, "envelope": envelope}


def _valid(envelope):
    try:
        data = json.loads(envelope)
        return (
            isinstance(data, dict)
            and set(data) == {"v", "salt", "pass", "recovery"}
            and data["v"] == 1
            and all(
                len(base64.b64decode(data[field], validate=True)) == size
                for field, size in (("salt", 16), ("pass", 60), ("recovery", 60))
            )
        )
    except (ValueError, TypeError, binascii.Error):
        return False


@frappe.whitelist(methods=["POST"])
def create(envelope: str, user: str):
    if user != _user():
        raise frappe.PermissionError
    if len(envelope) > 512 or not _valid(envelope):
        frappe.throw("Invalid wrapped keys")
    current = status()
    if current["envelope"]:
        frappe.throw("Encryption is already set up. Reload and unlock your photos.")
    frappe.get_doc(
        {"doctype": "Photo Vault", "user": current["user"], "envelope": envelope}
    ).insert(ignore_permissions=True)
    return current["user"]


@frappe.whitelist(methods=["POST"])
def missing(names: list[str] | str):
    names = json.loads(names) if isinstance(names, str) else names
    if len(names) > 2000 or not all(isinstance(name, str) and TITLE.fullmatch(name) for name in names):
        frappe.throw("Invalid encrypted filenames")
    if not names:
        return []
    found = frappe.get_all(drive.NODE, filters={**_files(), "title": ["in", names]}, pluck="title")
    return sorted(set(names) - set(found))


@frappe.whitelist(methods=["POST"])
def library(start: int = 0, title: str | None = None):
    filters = _files()
    if title is not None:
        if not TITLE.fullmatch(title):
            frappe.throw("Invalid encrypted filename")
        filters["title"] = title
    return frappe.get_all(
        drive.NODE,
        filters=filters,
        fields=["name", "title"],
        order_by="creation desc, name desc",
        start=max(0, cint(start)),
        page_length=48,
    )


def _packet(stream):
    header = stream.read(8)
    length = int.from_bytes(header[4:], "big")
    if len(header) != 8 or header[:4] not in (b"PHE1", b"PHE2") or not 28 <= length <= MAX_PREVIEW:
        raise frappe.ValidationError
    if header[:4] == b"PHE2" and length < 152:
        raise frappe.ValidationError
    data = stream.read(length)
    if len(data) != length:
        raise frappe.ValidationError
    return data


def _read(node):
    filters = {**_files(), "name": node, "state": ["in", ["Active", "Trashed"]]}
    if not isinstance(node, str) or not node or not frappe.db.exists(drive.NODE, filters):
        raise frappe.PermissionError
    if frappe.db.exists("Photo Hidden", {"user": _user(), "file": node}):
        from photos.api.hidden import _require_unlocked

        _require_unlocked()
    stream, _ = storage.read_file(node)
    return stream


def _binary(data):
    return Response(
        data,
        mimetype="application/octet-stream",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@frappe.whitelist(methods=["GET"])
def preview(node: str):
    with _read(node) as stream:
        return _binary(_packet(stream))


@frappe.whitelist(methods=["GET"])
def original(node: str):
    stream = _read(node)
    response = _binary(iter(lambda: stream.read(256 * 1024), b""))
    response.call_on_close(stream.close)
    return response


PLAINTEXT_METHODS = {
    "photos.api.collect.upload",
    "photos.api.google.import_picked",
    "photos.api.takeout.start_import",
    "photos.api.photos.save_to_library",
    "photos.api.edit.trim_video",
    "photos.api.edit.export_frame",
    "photos.api.edit.create_animation",
    "photos.api.movies.create_movie",
}


def guard_upload():
    request = getattr(frappe.local, "request", None)
    if not request:
        return
    path = request.path.rstrip("/")
    method = path.partition("/method/")[2] or frappe.form_dict.get("cmd")
    if not isinstance(method, str):
        method = ""
    if method in PLAINTEXT_METHODS or (method == "photos.api.albums.find_me" and request.files):
        frappe.throw("This operation would expose unencrypted media.", frappe.PermissionError)
    if request.method != "POST":
        return
    if path != "/api/suite/drive/uploads" and method != "suite.drive.http.routes.upload_create":
        return
    fields = frappe.form_dict
    parent = fields.get("parent_node")
    if not isinstance(parent, str) or not parent:
        return
    title = fields.get("filename")
    if not isinstance(title, str):
        return
    encrypted = title.lower().endswith(".penc")
    mime = fields.get("mime")
    inferred = mimetypes.guess_file_type(title)[0] or ""
    if not encrypted and not any(
        value.lower().startswith(("image/", "video/")) for value in (mime, inferred) if isinstance(value, str)
    ):
        return
    row = frappe.db.get_value(drive.NODE, parent, ["title", "parent_node", "root", "owner"], as_dict=True)
    if not row or row.title != drive.LIBRARY_FOLDER or row.parent_node != row.root:
        return
    if drive.personal_root(row.owner, create=False) != row.root:
        return
    enrolled = frappe.db.exists("Photo Vault", {"user": row.owner})
    if not enrolled and not encrypted:
        return
    if (
        row.owner != _user()
        or not TITLE.fullmatch(title)
        or fields.get("mime") != "application/octet-stream"
        or fields.get("replaces")
        or not enrolled
    ):
        frappe.throw("Use an updated Photos client to upload encrypted media.", frappe.PermissionError)
