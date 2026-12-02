import hashlib
import json
import secrets

import frappe
from frappe.rate_limiter import rate_limit
from frappe.utils import format_datetime, now_datetime

from photos.api.albums import album_access, can_read, visible_files

QUICK_FILES = 200
QUICK_BYTES = 500 * 1024 * 1024
QUICK_TIMEOUT = 20 * 60


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=30, seconds=60 * 60, user_based=True)
def export_files(files: list[str] | str, album: str | None = None):
    files = json.loads(files) if isinstance(files, str) else files
    for name in files:
        if not can_read(name, album):
            frappe.throw("You don't have access to one of these photos.", frappe.PermissionError)
    if album and not album_access(album)["download"]:
        frappe.throw("Downloads are turned off for this album.", frappe.PermissionError)
    return _enqueue(files, _title("Photos"))


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=30, seconds=60 * 60, user_based=True)
def export_album(album: str):
    access = album_access(album)
    if not access["read"] or not access["download"]:
        frappe.throw("You don't have access to this album.", frappe.PermissionError)
    title = frappe.db.get_value("Photo Album", album, "title")
    return _enqueue(visible_files(album), _title(title), by_album=title)


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=30, seconds=60 * 60, user_based=True)
def export_library():
    from photos.api.hidden import _unlocked
    from photos.api.photos import Node, media_base

    files = [
        row[0]
        for row in media_base(check_permission=False, archived=None, hidden=None if _unlocked() else False)
        .select(Node.name)
        .where(Node.owner == frappe.session.user)
        .run()
    ]
    return _enqueue(files, _title("Photos library"))


def _title(prefix):
    return f"{prefix} export {format_datetime(now_datetime(), 'yyyy-MM-dd HH.mm')}"


def _enqueue(files, title, by_album=None):
    from photos.utils.export import running, track

    if not files:
        frappe.throw("There is nothing to export.")
    user = frappe.session.user
    export_id = hashlib.sha1(json.dumps([sorted(files), by_album]).encode()).hexdigest()[:12]
    if export_id in running(user):
        return {"id": export_id}
    token = secrets.token_hex(8)
    track(user, export_id, title=title, done=0, total=len(files), token=token)
    quick = _is_quick(files)
    frappe.enqueue(
        "photos.utils.export.build_export",
        queue="default" if quick else "long",
        timeout=QUICK_TIMEOUT if quick else 6 * 60 * 60,
        user=user,
        files=files,
        title=title,
        by_album=by_album,
        export_id=export_id,
        token=token,
    )
    return {"id": export_id}


def _is_quick(files):
    if len(files) > QUICK_FILES:
        return False
    size = frappe.db.sql("select sum(size) from `tabDrive Node` where name in %(files)s", {"files": files})
    return (size[0][0] or 0) <= QUICK_BYTES


@frappe.whitelist(methods=["POST"])
def cancel_export(export_id: str):
    from photos.utils.export import cancel

    cancel(frappe.session.user, export_id)


@frappe.whitelist()
def active_exports():
    from photos.utils.export import running

    return running(frappe.session.user)
