"""One-time client copy of eligible personal originals. Never replace or delete a source."""

import frappe
from pypika import functions as fn
from suite import drive as storage

from photos import drive
from photos.api import vault

MAX_BYTES = 64 * 1024 * 1024
TYPES = ("image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4", "video/quicktime", "video/webm")


# Only disk-backed clients advertise support for large originals. Keep the
# existing browser limit so that the decrypted verification buffer stays small.
STREAM_BYTES = 1024 * 1024 * 1024
STREAM_TYPES = (*TYPES, "image/heic", "image/heif", "video/x-matroska")


def _sources(user, *, streaming=True):
    from photos.api.photos import Container, Metadata, Node, media_base, taken

    if user != vault._user() or not vault.enrolled(user):
        raise frappe.PermissionError

    # media_base excludes hidden, archived, trashed and live companions.
    return (
        media_base(shared=False)
        .where(Node.owner == user)
        .where(Container.parent_node == Node.root)
        .where(Container.title == drive.LIBRARY_FOLDER)
        .where(Container.state == "Active")
        .where(Node.mime.isin(STREAM_TYPES if streaming else TYPES))
        .where(Node.size.between(1, STREAM_BYTES if streaming else MAX_BYTES))
        .where(Node.blob.notnull())
        .where(Metadata.name.notnull())
        .where(fn.Coalesce(Metadata.live_video, "") == "")
        .where(fn.Coalesce(Metadata.motion_photo, 0) == 0)
        .where(fn.Coalesce(Metadata.copied_blob, "") != Node.blob)
        .select(Node.name, Node.title, Node.blob, Node.size, Node.mime, Node.parent_node, taken.as_("taken"))
    )


@frappe.whitelist(methods=["POST"])
def pending(user: str, after: str = "", streaming: int = 0):
    from photos.api.photos import Node

    return (
        _sources(user, streaming=bool(streaming))
        .where(Node.name > after)
        .orderby(Node.name)
        .limit(24)
        .run(as_dict=True)
    )


def _source(user, node, blob):
    from photos.api.photos import Node

    rows = _sources(user).where(Node.name == node).where(Node.blob == blob).run(as_dict=True)
    if len(rows) != 1:
        raise frappe.PermissionError
    return rows[0]


@frappe.whitelist(methods=["POST"])
def original(user: str, node: str, blob: str):
    row = _source(user, node, blob)
    stream, _ = storage.read_file(row.name)
    response = vault._binary(iter(lambda: stream.read(256 * 1024), b""))
    response.call_on_close(stream.close)
    return response


@frappe.whitelist(methods=["POST"])
def finish(user: str, node: str, blob: str, upload_id: str, title: str):
    """Recheck visibility and owner just before committing the new encrypted sibling."""
    from suite.drive._core.upload import finish_upload
    from suite.drive.framework import principals_for

    row = _source(user, node, blob)
    if not vault.TITLE.fullmatch(title) or frappe.db.exists(
        drive.NODE, {"parent_node": row.parent_node, "title": title}
    ):
        raise frappe.PermissionError
    # Drive serializes sibling creation and refuses conflicts. Never pass replaces.
    name = finish_upload(principals_for(user), upload_id, parent_node=row.parent_node, title=title)
    node = frappe.qb.DocType(drive.NODE)
    if not vault._files().where(node.name == name).select(node.name).run():
        raise frappe.ValidationError
    return frappe.db.get_value(drive.NODE, name, ["name", "title", "parent_node", "size"], as_dict=True)


@frappe.whitelist(methods=["POST"])
def verified(user: str, node: str, blob: str, copy: str, title: str):
    row = _source(user, node, blob)
    target = frappe.qb.DocType(drive.NODE)
    if not vault._files().where(target.name == copy).where(target.title == title).select(target.name).run():
        raise frappe.PermissionError
    # Record only which version was processed. Deleting a copy must not recreate it.
    frappe.db.set_value("Photo Metadata", row.name, "copied_blob", row.blob, update_modified=False)
    return True
