import frappe
from frappe import _

from photos import drive
from photos.utils.privacy import impersonating

ROLES = {
    "read": drive.READ,
    "upload": drive.UPLOAD,
    "create": drive.UPLOAD,
    "write": drive.EDIT,
    "share": drive.MANAGE,
    "delete": drive.MANAGE,
}


def _node(entity):
    return entity if isinstance(entity, str) else entity.get("name")


def photo_access(entity, user=None):
    user = user or frappe.session.user
    if user == frappe.session.user and impersonating():
        return {}
    access = dict.fromkeys(ROLES, 0)
    with drive.as_user(user):
        for ptype in ("read", "upload", "write", "share"):
            if not drive.can(_node(entity), ROLES[ptype]):
                break
            access[ptype] = 1
    access["create"], access["delete"] = access["upload"], access["share"]
    return access


def can_access(entity, ptype, user=None):
    user = user or frappe.session.user
    if user == frappe.session.user and impersonating():
        return False
    role = ROLES.get(ptype, drive.EDIT)
    with drive.as_user(user):
        return drive.can(_node(entity), drive.READ) and (role == drive.READ or drive.can(_node(entity), role))


def block_impersonation():
    request = getattr(frappe.local, "request", None)
    if not request:
        return
    methods = (request.path.partition("/method/")[2], str(frappe.form_dict.get("cmd") or ""))
    if not request.path.startswith("/photos") and not any(method.startswith("photos.") for method in methods):
        return
    if impersonating():
        frappe.throw(_("Photos are private. Stop impersonating to see them."), frappe.PermissionError)
