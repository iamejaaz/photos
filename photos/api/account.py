import frappe
from frappe import _
from pypika import functions as fn

from photos import drive
from photos.utils.formats import derived_path

DELETION_REQUEST = "Personal Data Deletion Request"
OPEN_REQUEST = ("Pending Verification", "Pending Approval")
USER_DEFAULTS = ("photos_preferences", "photos_not_same_people", "photos_memories_seen")


@frappe.whitelist(methods=["POST"])
def delete_library():
    user = _own_account()
    frappe.enqueue(
        "photos.api.account.purge_library",
        user=user,
        queue="long",
        timeout=4 * 60 * 60,
        job_id=f"photos-purge::{user}",
        deduplicate=True,
        enqueue_after_commit=True,
    )


@frappe.whitelist(methods=["POST"])
def delete_account():
    user = _own_account()
    if frappe.db.exists(DELETION_REQUEST, {"email": user, "status": ["in", OPEN_REQUEST]}):
        return
    try:
        frappe.get_doc({"doctype": DELETION_REQUEST, "email": user}).insert(ignore_permissions=True)
    except frappe.OutgoingEmailError:
        frappe.clear_messages()
        frappe.throw(
            _("This site can't send the confirmation email yet. Ask your administrator to set up email.")
        )


@frappe.whitelist()
def account_deletion_status():
    return frappe.db.get_value(
        DELETION_REQUEST, {"email": frappe.session.user, "status": ["in", OPEN_REQUEST]}, "status"
    )


@frappe.whitelist()
def storage():
    from photos.api.photos import Node, media_base

    query = media_base(shared=False, archived=None, hidden=None).select(fn.Count("*"))
    total = query.run()[0][0]
    videos = query.where(Node.mime.like("video/%")).run()[0][0]
    return {**drive.storage_usage(), "photos": total - videos, "videos": videos}


def after_account_deletion(doc, method=None):
    if doc.status == "Deleted":
        frappe.enqueue(
            "photos.api.account.purge_library",
            user=doc.name,
            email=doc.email,
            queue="long",
            timeout=4 * 60 * 60,
            job_id=f"photos-purge::{doc.name}",
            deduplicate=True,
            enqueue_after_commit=True,
        )


def purge_library(user, email=None):
    previous = frappe.session.user
    frappe.set_user(user)
    try:
        files = _media_files(user)
        failed = set()
        for start in range(0, len(files), drive.BATCH_SIZE):
            result = drive.purge(files[start : start + drive.BATCH_SIZE])
            for row in result["failed"]:
                frappe.log_error(f"Photos could not delete {row['node']}")
                failed.add(row["node"])
            for name in result["ok"]:
                for path in derived_path(name, "").parent.glob(f"{name}.*"):
                    path.unlink(missing_ok=True)
            frappe.db.commit()
        _delete_records(user, [name for name in files if name not in failed], email)
        frappe.db.commit()
    finally:
        frappe.set_user(previous)
    frappe.publish_realtime("photos_library_deleted", {"failed": len(failed)}, user=user, after_commit=True)


def _media_files(user):
    from photos.api.photos import library_media

    return library_media(user)


def _delete_records(user, files, email=None):
    for album in frappe.get_all("Photo Album", filters={"owner": user}, pluck="name"):
        frappe.delete_doc("Photo Album", album, ignore_permissions=True, force=True)
    for doctype in ("Photo Person", "Photo Album Activity", "Photo Import"):
        frappe.db.delete(doctype, {"owner": user})
    for doctype in ("Photo Archive", "Photo Hidden"):
        frappe.db.delete(doctype, {"user": user})
    for start in range(0, len(files), 500):
        batch = files[start : start + 500]
        for doctype in ("Photo Face", "Photo Metadata", "Photo Album Item", "Photo Archive", "Photo Hidden"):
            frappe.db.delete(doctype, {"file": ["in", batch]})
    for key in USER_DEFAULTS:
        for parent in {user, email or user}:
            frappe.defaults.clear_user_default(key, parent)


def _own_account():
    user = frappe.session.user
    if user in ("Guest", "Administrator"):
        frappe.throw(_("This account can't be deleted from Photos."), frappe.PermissionError)
    return user
