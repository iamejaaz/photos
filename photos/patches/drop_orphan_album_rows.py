import frappe


def execute():
    for doctype in ("Photo Album Item", "Photo Album Activity"):
        names = frappe.db.sql_list(
            f"""
            select r.name from `tab{doctype}` r
            left join `tabPhoto Album` a on a.name = r.album
            where r.album is not null and r.album != '' and a.name is null
            """
        )
        for start in range(0, len(names), 500):
            frappe.db.delete(doctype, {"name": ["in", names[start : start + 500]]})
