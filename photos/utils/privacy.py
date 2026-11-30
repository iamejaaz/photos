import frappe


def in_request():
    return getattr(frappe.local, "request", None) is not None


def guarded():
    return in_request() or getattr(frappe.local, "job", None) is not None


def impersonating():
    return in_request() and bool((frappe.session.data or {}).get("impersonated_by"))


class PrivateRow:
    owner_field = "owner"

    def belongs_to(self):
        return self.get(self.owner_field)

    def has_permission(self, permtype="read", *, debug=False, user=None):
        user = user or frappe.session.user
        if guarded() and not self.flags.ignore_permissions and (self.belongs_to() != user or impersonating()):
            return False
        return super().has_permission(permtype, debug=debug, user=user)


PRIVATE_ROWS = {
    "Photo Metadata": "owner",
    "Photo Person": "owner",
    "Photo Import": "owner",
    "Photo Archive": "user",
    "Photo Hidden": "user",
}


def private_rows_condition(user=None, doctype=None):
    if impersonating():
        return "1 = 0"
    user = frappe.db.escape(user or frappe.session.user)
    if doctype == "Photo Face":
        return f"`tabPhoto Face`.`file` in (select `name` from `tabDrive Node` where `owner` = {user})"
    return f"`tab{doctype}`.`{PRIVATE_ROWS[doctype]}` = {user}"
