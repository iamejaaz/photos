import frappe

from photos.photos.doctype.photo_album.photo_album import create_node


def execute():
    _add_column()
    if not frappe.db.has_column("File", "content_doctype"):
        return
    frappe.db.sql(
        """
        update `tabPhoto Album` album
        join `tabFile` file on file.content_doctype = 'Photo Album' and file.content_docname = album.name
        set album.node = file.name
        where coalesce(album.node, '') = ''
        """
    )


def fill_from(database: str = "photos_premigrate"):
    _add_column()
    database = database.replace("`", "")
    frappe.db.sql(
        f"""
        update `tabPhoto Album` album
        join `{database}`.`tabFile` file
            on file.content_doctype = 'Photo Album' and file.content_docname = album.name
        join `tabDrive Node` node on node.name = file.name
        set album.node = file.name
        where coalesce(album.node, '') = ''
        """
    )
    create_missing()
    frappe.db.commit()


def create_missing():
    for album in frappe.get_all(
        "Photo Album", filters={"node": ["is", "not set"]}, fields=["name", "owner", "title"]
    ):
        if node := create_node(album.owner, album.title):
            frappe.db.set_value("Photo Album", album.name, "node", node, update_modified=False)


def _add_column():
    if not frappe.db.has_column("Photo Album", "node"):
        frappe.db.sql_ddl("alter table `tabPhoto Album` add column `node` varchar(140)")
        frappe.clear_cache(doctype="Photo Album")
