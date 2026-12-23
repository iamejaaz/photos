import json

import frappe


def names(value):
    value = json.loads(value) if isinstance(value, str) else value
    if value is not None and not (isinstance(value, list) and all(isinstance(item, str) for item in value)):
        frappe.throw("Invalid list")
    return value
