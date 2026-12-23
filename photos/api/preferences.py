import json

import frappe

from photos.utils import saved_default

DEFAULTS = {
    "memories": True,
    "memory_hidden_people": [],
    "memory_removed": [],
    "me": None,
    "timeline_libraries": [],
}
REMOVED_LIMIT = 2000


@frappe.whitelist()
def get_preferences(fresh: bool = False):
    saved = saved_default("photos_preferences") if fresh else frappe.defaults.get_user_default("photos_preferences")
    return DEFAULTS | (json.loads(saved) if saved else {})


@frappe.whitelist(methods=["POST"])
def save_preferences(memories: bool = True, memory_hidden_people: list[str] | str | None = None):
    hidden = (
        json.loads(memory_hidden_people) if isinstance(memory_hidden_people, str) else memory_hidden_people
    )
    own = set(frappe.get_all("Photo Person", filters={"owner": frappe.session.user}, pluck="name"))
    values = get_preferences(fresh=True) | {
        "memories": bool(memories),
        "memory_hidden_people": [p for p in hidden or [] if p in own],
    }
    return _save(values)


@frappe.whitelist(methods=["POST"])
def remove_from_memories(file: str):
    values = get_preferences(fresh=True)
    removed = [name for name in values["memory_removed"] if name != file] + [file]
    return _save(values | {"memory_removed": removed[-REMOVED_LIMIT:]})


@frappe.whitelist(methods=["POST"])
def set_me(person: str | None = None):
    if person:
        from photos.api.people import _own

        _own(person)
    values = get_preferences(fresh=True) | {"me": person or None}
    frappe.defaults.set_user_default("photos_preferences", json.dumps(values))
    return values


def my_person(user=None):
    user = user or frappe.session.user
    if user == "Guest":
        return None
    saved = frappe.defaults.get_user_default("photos_preferences", user)
    person = (json.loads(saved) if saved else {}).get("me")
    if person and frappe.db.get_value("Photo Person", person, "owner") == user:
        return person
    return None


def _save(values):
    from photos.api.photos import forget_memories

    frappe.defaults.set_user_default("photos_preferences", json.dumps(values))
    forget_memories(frappe.session.user)
    return values
