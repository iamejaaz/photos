import frappe

from photos.api.photos import Face, Metadata, _relative_dates
from photos.utils.privacy import impersonating


def add_search_fields(page):
    """Send legacy search terms only for rows already authorized by the timeline."""
    page["search_ranges"] = {
        phrase: [str(first), str(last)] for phrase, (first, last) in _relative_dates().items()
    }
    if impersonating():
        return
    rows = {
        row.name: row
        for row in page["rows"]
        if row.owner == frappe.session.user and not row.get("encrypted")
    }
    if not rows:
        return

    for file, *terms in (
        frappe.qb.from_(Metadata)
        .select(Metadata.file, Metadata.labels, Metadata.things, Metadata.description, Metadata.text)
        .where(Metadata.file.isin(list(rows)))
        .run()
    ):
        rows[file]["search_terms"] = [term for term in terms if term]

    person = frappe.qb.DocType("Photo Person")
    for file, name in (
        frappe.qb.from_(Face)
        .join(person)
        .on(Face.person == person.name)
        .select(Face.file, person.person_name)
        .where(Face.file.isin(list(rows)))
        .where(person.owner == frappe.session.user)
        .where(person.hidden == 0)
        .where(Face.not_a_face == 0)
        .distinct()
        .run()
    ):
        if name:
            rows[file].setdefault("search_terms", []).append(name)
