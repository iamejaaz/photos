import frappe


def execute():
    if not (frappe.db.has_column("File", "file_modified") and frappe.db.has_column("File", "status")):
        return
    frappe.db.sql(
        """
        update `tabPhoto Metadata` meta
        join `tabFile` file on file.name = meta.file
        set meta.taken_on = coalesce(file.file_modified, file.creation), meta.date_from_file = 1
        where meta.taken_on is null and file.status = 'Active'
        """
    )
