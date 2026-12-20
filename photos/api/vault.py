import base64
import json
import mimetypes
import re

import frappe
from frappe.utils import cint
from pypika import Order
from pypika import functions as fn
from suite import drive as storage
from werkzeug.wrappers import Response

from photos import drive
from photos.utils.privacy import impersonating

TITLE = re.compile(r"[a-f0-9]{64}\.penc")
MAX_PREVIEW = 512 * 1024
BINARY = "application/octet-stream"


def _user():
    if frappe.session.user == "Guest" or impersonating():
        raise frappe.PermissionError
    return frappe.session.user


def enrolled(user):
    return bool(user and user != "Guest" and frappe.db.exists("Photo Vault", {"user": user}))


def register_upload(doc, method=None):
    """Record the node and immutable blob together, never a filename-based ownership claim."""
    if (
        doc.kind != "file"
        or doc.mime != BINARY
        or not doc.blob
        or not TITLE.fullmatch(doc.title or "")
        or doc.owner != frappe.session.user
        or not enrolled(doc.owner)
    ):
        return
    root = drive.personal_root(doc.owner, create=False)
    if not root or doc.root != root or not frappe.db.exists(
        drive.NODE, {"name": doc.parent_node, "parent_node": root, "kind": "folder", "title": drive.LIBRARY_FOLDER}
    ):
        return
    stream, _ = storage.read_file(doc.name)
    with stream:
        _packet(stream, doc.title)
    frappe.get_doc({
        "doctype": "Photo Metadata",
        "file": doc.name,
        "source": "vault:" + doc.blob,
    }).insert(ignore_permissions=True)


def _previous_uploads(node, scope, root):
    """Earlier builds did not mark uploads. Verify the container for reads only."""
    folder = frappe.qb.DocType(drive.NODE).as_("library")
    folders = frappe.qb.from_(folder).select(folder.name).where(
        (folder.parent_node == root) & (folder.title == drive.LIBRARY_FOLDER) & (folder.kind == "folder")
    )
    marker = frappe.qb.DocType("Photo Metadata")
    query = (
        frappe.qb.from_(node)
        .left_join(marker).on(marker.file == node.name)
        .select(node.name, node.title)
        .where(scope)
        .where(node.parent_node.isin(folders))
        .where(node.title.like("%.penc"))
        .where(marker.source.isnull())
    )
    names = []
    for name, title in query.run():
        if not TITLE.fullmatch(title):
            continue
        stream, _ = storage.read_file(name)
        with stream:
            try:
                _packet(stream, title)
            except frappe.ValidationError:
                continue
        names.append(name)
    return names


def encrypted_condition(node, *, registered_only=False, root=None, match=None):
    """Use the same owner, root and blob restrictions for the timeline and direct reads."""
    user = _user()
    root = root or drive.personal_root(user, create=False)
    scope = (node.root == (root or "")) & (node.owner == user) & (node.kind == "file") & (node.mime == BINARY)
    if match is not None:
        scope &= match
    marker = frappe.qb.DocType("Photo Metadata").as_("encrypted_marker")
    registered = node.name.isin(
        frappe.qb.from_(marker)
        .select(marker.file)
        .where(marker.file == node.name)
        .where(marker.source == fn.Concat("vault:", node.blob))
    )
    if root and not registered_only:
        previous = _previous_uploads(node, scope, root)
        if previous:
            registered |= node.name.isin(previous)
    return scope & registered


def _files(states=("Active",), *, match=None, registered_only=False, root=None):
    node = frappe.qb.DocType(drive.NODE)
    scope = node.state.isin(states)
    if match is not None:
        scope &= match
    return frappe.qb.from_(node).where(
        encrypted_condition(node, registered_only=registered_only, root=root, match=scope)
    )


@frappe.whitelist(methods=["POST"])
def status():
    user = _user()
    envelope = frappe.db.get_value("Photo Vault", {"user": user}, "envelope")
    if not envelope and _files(("Active", "Trashed")).select("name").limit(1).run():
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
    except (ValueError, TypeError):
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
    node = frappe.qb.DocType(drive.NODE)
    found = _files(match=node.title.isin(names)).select(node.title).run(pluck=True)
    return sorted(set(names) - set(found))


@frappe.whitelist(methods=["POST"])
def library(start: int = 0, title: str | None = None):
    node = frappe.qb.DocType(drive.NODE)
    if title is not None and not TITLE.fullmatch(title):
        frappe.throw("Invalid encrypted filename")
    query = _files(match=node.title == title if title is not None else None)
    return (
        query.select(node.name, node.title)
        .orderby(node.creation, node.name, order=Order.desc)
        .offset(max(0, cint(start)))
        .limit(48)
        .run(as_dict=True)
    )


def _packet(stream, title=None):
    header = stream.read(8)
    length = int.from_bytes(header[4:], "big")
    if len(header) != 8 or header[:4] not in (b"PHE1", b"PHE2") or not 28 <= length <= MAX_PREVIEW:
        raise frappe.ValidationError
    if header[:4] == b"PHE2" and length < 152:
        raise frappe.ValidationError
    data = stream.read(length)
    if title and header[:4] == b"PHE2" and data[:64] != title[:64].encode("ascii"):
        raise frappe.ValidationError
    if len(data) != length:
        raise frappe.ValidationError
    return data


def _read(node):
    if not isinstance(node, str) or not node:
        raise frappe.PermissionError
    table = frappe.qb.DocType(drive.NODE)
    # Fast path for registered files avoids reading the old container twice.
    for registered_only in (True, False):
        query = _files(("Active", "Trashed"), match=table.name == node, registered_only=registered_only)
        if query.select(table.name).limit(1).run():
            break
    else:
        raise frappe.PermissionError
    if frappe.db.exists("Photo Hidden", {"user": _user(), "file": node}):
        from photos.api.hidden import _require_unlocked

        _require_unlocked()
    stream, _ = storage.read_file(node)
    return stream


def _binary(data):
    return Response(
        data,
        mimetype=BINARY,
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
    "photos.api.takeout.create_import",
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
    if method in PLAINTEXT_METHODS and enrolled(frappe.session.user):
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
    protected = enrolled(row.owner)
    if not protected and not encrypted:
        return
    if (
        row.owner != _user()
        or not TITLE.fullmatch(title)
        or fields.get("mime") != BINARY
        or fields.get("replaces")
        or not protected
    ):
        frappe.throw("Use an updated Photos client to upload encrypted media.", frappe.PermissionError)
