import json

import frappe


def names(value):
    value = json.loads(value) if isinstance(value, str) else value
    if value is not None and not (isinstance(value, list) and all(isinstance(item, str) for item in value)):
        frappe.throw("Invalid list")
    return value


def lock_user(user):
    frappe.db.get_value("User", user, "name", for_update=True)


def saved_default(key, user=None):
    user = user or frappe.session.user
    lock_user(user)
    return frappe.db.get_value("DefaultValue", {"parent": user, "defkey": key}, "defvalue", for_update=True)
