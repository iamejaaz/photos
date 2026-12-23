import frappe
from pypika import functions as fn

from photos import drive
from photos.api import vault


@frappe.whitelist(methods=["POST"])
def pending(user: str, after: str = "", streaming: int = 0):
    return []


def _copied(user):
    node, meta, blob = (frappe.qb.DocType(doctype) for doctype in (drive.NODE, "Photo Metadata", "File Blob"))
    return (
        frappe.qb.from_(meta)
        .join(node)
        .on(node.name == meta.file)
        .left_join(blob)
        .on(blob.name == meta.copied_blob)
        .where(node.owner == user)
        .where(node.state == "Active")
        .where(fn.Coalesce(meta.copied_blob, "") != "")
        .where((meta.copied_blob == node.blob) | meta.source.like("vault:%"))
        .select(node.name, node.parent_node, fn.Coalesce(blob.checksum, meta.copied_blob).as_("checksum"))
    )


@frappe.whitelist(methods=["POST"])
def copies():
    return _copied(vault._user()).limit(500).run(as_dict=True)


@frappe.whitelist(methods=["POST"])
def retire(copies: dict):
    rows = {row.name: row for row in _copied(vault._user()).run(as_dict=True)}
    node = frappe.qb.DocType(drive.NODE)
    done = 0
    for name, title in copies.items():
        row = rows.get(name)
        if not row or not vault.TITLE.fullmatch(title):
            continue
        copy = (
            vault._files()
            .where(node.parent_node == row.parent_node)
            .where(node.title == title)
            .where(node.name != name)
            .select(node.name)
            .run(pluck=True)
        )
        if copy:
            drive.trash(copy)
        frappe.db.set_value("Photo Metadata", name, "copied_blob", None, update_modified=False)
        done += 1
    return done
