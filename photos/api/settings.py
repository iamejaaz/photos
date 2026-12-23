import frappe

from photos.smart.settings import FEATURES, SETTINGS
from photos.utils.managers import is_manager, only_managers


@frappe.whitelist()
def get_settings():
    settings = frappe.get_cached_doc(SETTINGS)
    manager = is_manager()
    return {
        **{feature: bool(settings.get(feature)) for feature in FEATURES},
        "status": settings.setup_status,
        "error": settings.setup_error if manager else None,
        "can_manage": manager,
    }


@frappe.whitelist(methods=["POST"])
def save_settings(
    people: bool = False,
    places: bool = False,
    things: bool = False,
    text: bool = False,
    smart_search: bool = False,
):
    only_managers()
    values = {
        "people": int(people),
        "places": int(places),
        "things": int(things),
        "text": int(text),
        "smart_search": int(smart_search),
    }
    settings = frappe.get_doc(SETTINGS)
    settings.update(values)
    settings.save()
    return get_settings()
