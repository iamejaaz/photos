import frappe
from frappe import _
from frappe.utils.password import remove_encrypted_password
from pypika import functions as fn

from photos import drive
from photos.utils import lock_user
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
    lock_user(user)
    if frappe.db.get_value(
        DELETION_REQUEST, {"email": user, "status": ["in", OPEN_REQUEST]}, "name", for_update=True
    ):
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
    return {**drive.storage_usage(), "photos": total - videos, "videos": videos, "largest": True}


def after_account_deletion(doc, method=None):
    if doc.status == "Deleted":
        frappe.enqueue(
            "photos.api.account.purge_library",
            user=doc.name,
            email=doc.email,
            queue="long",
            timeout=4 * 60 * 60,
            job_id=f"photos-account-purge::{doc.name}",
            deduplicate=True,
            enqueue_after_commit=True,
        )


def purge_library(user, email=None):
    from photos.api import google
    from photos.api.photos import library_media
    from photos.api.vault import _files

    erasing = email is not None
    if erasing and not frappe.db.exists(
        DELETION_REQUEST, {"name": user, "status": "Deleted", "email": email}
    ):
        frappe.throw(_("Account deletion has not been confirmed."), frappe.PermissionError)
    previous = frappe.session.user
    frappe.set_user(user)
    try:
        if erasing:
            remove_encrypted_password("User", user, google.TOKEN_FIELD)
            frappe.defaults.clear_user_default(google.ACCOUNT, user)
            frappe.db.commit()
        root = drive.personal_root(user, create=False)
        if erasing and not root:
            # Suite archives the personal root when Frappe disables the account.
            root = frappe.db.get_value(
                "Drive Root", {"kind": "Personal", "user": user, "state": "Archived"}, "name"
            )
            if not root:
                frappe.throw(_("Cannot locate the deleted account's Drive. Recovery keys retained."))
        files = library_media(user, root=root)
        if erasing:
            protected = _files(("Active", "Trashed"), root=root)
            files.extend(protected.select("name").run(pluck=True))
        failed = set()
        for start in range(0, len(files), drive.BATCH_SIZE):
            batch = files[start : start + drive.BATCH_SIZE]
            deleted = set(drive.purge(batch)["ok"]).intersection(batch)
            failed.update(set(batch) - deleted)
            for name in deleted:
                for path in derived_path(name, "").parent.glob(f"{name}.*"):
                    path.unlink(missing_ok=True)
            _forget_deleted(list(deleted))
            frappe.db.commit()
        if erasing:
            remaining = _files(("Active", "Trashed"), root=root)
            failed.update(remaining.select("name").run(pluck=True))
        if not failed:
            _delete_records(user, email)
            if erasing:
                frappe.db.delete("Photo Vault", {"user": user})
        if failed:
            frappe.log_error(f"Photos could not delete {len(failed)} library items")
        frappe.db.commit()
    finally:
        frappe.set_user(previous)
    frappe.publish_realtime("photos_library_deleted", {"failed": len(failed)}, user=user, after_commit=True)


def _forget_deleted(files):
    if not files:
        return
    for doctype in ("Photo Face", "Photo Metadata", "Photo Album Item", "Photo Archive", "Photo Hidden"):
        frappe.db.delete(doctype, {"file": ["in", files]})


def _delete_records(user, email=None):
    for album in frappe.get_all("Photo Album", filters={"owner": user}, pluck="name"):
        frappe.db.delete("Photo Album Item", {"album": album})
        frappe.db.delete("Photo Album Activity", {"album": album})
        frappe.delete_doc("Photo Album", album, ignore_permissions=True, force=True)
    for doctype in ("Photo Person", "Photo Album Activity", "Photo Import"):
        frappe.db.delete(doctype, {"owner": user})
    for key in USER_DEFAULTS:
        for parent in {user, email or user}:
            frappe.defaults.clear_user_default(key, parent)


def _own_account():
    user = frappe.session.user
    if user in ("Guest", "Administrator"):
        frappe.throw(_("This account can't be deleted from Photos."), frappe.PermissionError)
    return user
