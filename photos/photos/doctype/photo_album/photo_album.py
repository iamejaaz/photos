# Copyright (c) 2026, Frappe Technologies Pvt. Ltd. and contributors
# For license information, please see license.txt

import re

import frappe
from werkzeug.exceptions import HTTPException
from werkzeug.utils import redirect
from frappe.model.document import Document

from photos import drive

ALBUMS_FOLDER = "Albums"


class PhotoAlbum(Document):
    def autoname(self):
        self.name = frappe.generate_hash(length=20)

    def after_insert(self):
        if not self.get("node"):
            self.db_set("node", create_node(self.owner, self.title), update_modified=False)

    def on_update(self):
        if self.flags.in_insert or not self.node or not self.has_value_changed("title"):
            return
        parent = frappe.db.get_value(drive.NODE, self.node, "parent_node")
        try:
            drive.rename(self.node, drive.free_title(parent, self.title, exclude=self.node))
        except drive.DriveError:
            frappe.clear_last_message()
            frappe.log_error(f"Photos could not rename the folder of album {self.name}")

    def on_trash(self):
        if self.node and frappe.db.exists(drive.NODE, self.node):
            drive.purge([self.node])


def open_album_node():
    from photos.api import albums

    request = getattr(frappe.local, "request", None)
    if request is None or request.method not in ("GET", "HEAD"):
        return
    match = re.fullmatch(r"/d/([A-Za-z0-9]+)/?", request.path)
    if not match:
        return
    node = match.group(1)
    guest = frappe.session.user == "Guest"
    if guest and albums.too_many_lookups():
        return
    album = frappe.db.get_value("Photo Album", {"node": node}, "name")
    if guest and album and not albums._has_public_link(album):
        return
    if guest and not album and not frappe.db.exists(drive.NODE, node):
        albums._count_failed_lookup()
    if album:
        raise HTTPException(response=redirect(f"/photos/albums/{album}", code=302))


def create_node(owner, title):
    if not drive.personal_root(owner):
        return None
    with drive.as_user(owner):
        return drive.create_folder(drive.ensure_folder(drive.library_folder(owner), ALBUMS_FOLDER), title)
