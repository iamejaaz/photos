import frappe


@frappe.whitelist(methods=["POST"])
def pending(user: str, after: str = "", streaming: int = 0):
    return []
