import base64
import binascii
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
        or doc.mime != "application/octet-stream"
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


def encrypted_condition(node):
    marker = frappe.qb.DocType("Photo Metadata").as_("encrypted_marker")
    registered = (
        frappe.qb.from_(marker)
        .select(marker.file)
        .where(marker.file == node.name)
        .where(marker.source == fn.Concat("vault:", node.blob))
    )
    return (node.kind == "file") & (node.mime == "application/octet-stream") & node.name.isin(registered)


def _previous_uploads(user, root, only=None):
    """Earlier builds did not mark uploads. Verify the container for reads only."""
    if not root:
        return []
    folder = frappe.db.get_value(
        drive.NODE, {"parent_node": root, "title": drive.LIBRARY_FOLDER, "kind": "folder"}, "name"
    )
    if not folder:
        return []
    node = frappe.qb.DocType(drive.NODE)
    marker = frappe.qb.DocType("Photo Metadata")
    query = (
        frappe.qb.from_(node)
        .left_join(marker)
        .on(marker.file == node.name)
        .select(node.name, node.title)
        .where(node.root == root)
        .where(node.parent_node == folder)
        .where(node.owner == user)
        .where(node.kind == "file")
        .where(node.mime == "application/octet-stream")
        .where(node.title.like("%.penc"))
        .where(marker.source.isnull())
    )
    if only:
        query = query.where(node.name == only)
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


def readable_condition(node, user, root, only=None):
    registered = encrypted_condition(node)
    previous = _previous_uploads(user, root, only)
    return registered | node.name.isin(previous) if previous else registered


def _files(states=("Active",), *, only=None, registered_only=False, root=None):
    user = _user()
    root = root or drive.personal_root(user, create=False)
    node = frappe.qb.DocType(drive.NODE)
    return (
        frappe.qb.from_(node)
        .where(node.root == (root or ""))
        .where(node.owner == user)
        .where(node.state.isin(states))
        .where(encrypted_condition(node) if registered_only else readable_condition(node, user, root, only))
    )


def _has_files():
    return bool(_files(("Active", "Trashed")).select("name").limit(1).run())


@frappe.whitelist(methods=["POST"])
def status():
    user = _user()
    envelope = frappe.db.get_value("Photo Vault", {"user": user}, "envelope")
    if not envelope and _has_files():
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
    node = frappe.qb.DocType(drive.NODE)
    found = _files().where(node.title.isin(names)).select(node.title).run(pluck=True)
    return sorted(set(names) - set(found))


@frappe.whitelist(methods=["POST"])
def library(start: int = 0, title: str | None = None):
    node = frappe.qb.DocType(drive.NODE)
    query = _files()
    if title is not None:
        if not TITLE.fullmatch(title):
            frappe.throw("Invalid encrypted filename")
        query = query.where(node.title == title)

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
    registered = _files(("Active", "Trashed"), registered_only=True)
    if not registered.where(table.name == node).select(table.name).limit(1).run():
        prior = _files(("Active", "Trashed"), only=node)
        if not prior.where(table.name == node).select(table.name).limit(1).run():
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
        or fields.get("mime") != "application/octet-stream"
        or fields.get("replaces")
        or not protected
    ):
        frappe.throw("Use an updated Photos client to upload encrypted media.", frappe.PermissionError)
