import re

import frappe

from photos import drive
from photos.api import vault
from photos.utils.metadata import extract


def safe_name(text, fallback):
    return re.sub(r'[\x00-\x1f/\\:*?"<>|]', "", str(text or "")).strip(" .")[:120] or fallback


def add_file(path, owner, taken, parent=None):
    name = store_file(path, owner, parent, taken)
    extract(name)
    return name


def store_file(path, owner, parent=None, modified=None, *, album_owner=None):
    # Jobs and album contributions may outlive the request that authorized them.
    for user in sorted({owner, album_owner or owner}):
        vault.check_plaintext(user, writing=True)
    parent = parent or drive.library_folder(owner)
    frappe.flags.photos_inline_extract = True
    try:
        return drive.store(parent, path.name, path, content_modified=modified, user=owner)
    except drive.DriveOverQuota:
        _over_quota()
    finally:
        frappe.flags.photos_inline_extract = False


def check_quota(user, size):
    usage = drive.storage_usage(user)
    if usage["quota"] and usage["used"] + size > usage["quota"]:
        _over_quota()


def _over_quota():
    frappe.throw(
        "There is not enough storage left for this file. Free up some space and try again.",
        drive.DriveOverQuota,
    )


def _claim_key(user, source):
    return frappe.cache.make_key(f"photos-import:{user}:{source}")


def claim_import(user, source):
    return bool(frappe.cache.set(_claim_key(user, source), 1, nx=True, ex=30 * 60))


def release_import(user, source):
    frappe.cache.delete(_claim_key(user, source))
