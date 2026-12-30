import hashlib
import re

import frappe
from werkzeug.wsgi import FileWrapper

from photos.api import album_keys, albums, vault
from photos.api.albums import ALBUM, Node
from photos.smart import assets, settings


def _rules(user, lock=False):
    if not settings.enabled("people"):
        return []
    return frappe.db.get_values(
        ALBUM,
        filters={"owner": user, "encrypted": 1, "people_rule": ["is", "set"]},
        fieldname=["name", "key_epoch", "people_rule"],
        as_dict=True,
        order_by="name",
        for_update=lock,
    )


def _pending():
    meta = frappe.qb.DocType("Photo Metadata")
    return (
        vault._files()
        .join(meta)
        .on(meta.file == Node.name)
        .where(meta.live_of.isnull() & meta.library_keys.isnull())
        .where(meta.people_checked.isnull() | (meta.people_checked != Node.blob))
        .where(albums._visible_to_album())
        .select(Node.name, Node.title, Node.blob)
    )


@frappe.whitelist(methods=["POST"])
def set_rule(album: str, rule: str):
    album_keys._owner(album)
    album_keys._check(not rule or (rule.startswith("k:") and len(rule) <= 1024 * 1024))
    frappe.db.set_value(ALBUM, album, "people_rule", rule or None, update_modified=False)
    return True


@frappe.whitelist(methods=["POST"])
def pending(after: str = ""):
    rules = _rules(vault._user())
    if not rules:
        return {"rules": [], "files": []}
    files = _pending().where(Node.name > after).orderby(Node.name).limit(24).run(as_dict=True)
    return {"rules": rules, "files": files, "revision": _revision(rules)}


@frappe.whitelist(methods=["POST"])
def complete(node: str, blob: str, matches: dict, revision: str):
    user = vault._user()
    rules = _rules(user, lock=True)
    album_keys._check(rules and revision == _revision(rules))
    current = _pending().where(Node.name == node).for_update().run(as_dict=True)
    if not current or current[0].blob != blob:
        return False
    album_keys._check(set(matches).issubset(rule.name for rule in rules))
    for rule in rules:
        if rule.name in matches:
            album_keys.add(rule.name, rule.key_epoch, {node: matches[rule.name]})
    frappe.db.set_value("Photo Metadata", {"file": node}, "people_checked", blob, update_modified=False)
    return True


def _revision(rules):
    return hashlib.sha256(frappe.as_json(rules).encode()).hexdigest()


@frappe.whitelist()
def model(key: str):
    album_keys._check(key in ("face_detector", "face_embedder") and settings.enabled("people") and vault.enrolled(vault._user()))
    return vault._binary(FileWrapper(assets.path(key).open("rb"), buffer_size=256 * 1024))


MAX_PEOPLE = 12 * 1024 * 1024


def _digest(packet):
    return hashlib.sha256(packet.encode()).hexdigest() if packet else ""


@frappe.whitelist(methods=["POST"])
def saved_people(known: str = ""):
    packet = frappe.db.get_value("Photo Vault", {"user": vault._user()}, "people")
    digest = _digest(packet)
    return {"digest": digest, "packet": packet if digest != known else None, "enabled": settings.enabled("people")}


@frappe.whitelist(methods=["POST"])
def save_people(packet: str, before: str = ""):
    if len(packet) > MAX_PEOPLE or not re.fullmatch(r"[A-Za-z0-9+/]{56,}={0,2}", packet):
        raise frappe.ValidationError
    try:
        row = frappe.db.get_value("Photo Vault", {"user": vault._user()}, ["name", "people"], as_dict=True, for_update=True)
    except frappe.QueryDeadlockError:
        frappe.db.rollback()
        return {"digest": None}
    if not row:
        raise frappe.PermissionError
    if _digest(row.people) != before:
        return {"digest": None}
    frappe.db.set_value("Photo Vault", row.name, "people", packet, update_modified=False)
    return {"digest": _digest(packet)}
