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
        frappe.throw(
            "There is not enough storage left for this file. Free up some space and try again.",
            drive.DriveOverQuota,
        )
    finally:
        frappe.flags.photos_inline_extract = False
