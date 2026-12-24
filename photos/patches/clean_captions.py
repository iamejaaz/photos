import frappe
from frappe.utils import sanitize_html


def execute():
    for name, caption in frappe.get_all(
        "Photo Metadata",
        filters={"description": ["like", "%<%"]},
        fields=["name", "description"],
        as_list=True,
    ):
        if (clean := sanitize_html(caption)) != caption:
            frappe.db.set_value("Photo Metadata", name, "description", clean, update_modified=False)
