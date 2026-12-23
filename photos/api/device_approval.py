import base64
import json
import re

import frappe

from photos.api.vault import _user

LIFETIME = 300
SIZES = {"key": 32, "opening": 64, "answer": 72}


def _slot(user, part="request"):
    if user != _user():
        raise frappe.PermissionError
    return frappe.cache.make_key(f"photos:device-approval:{part}", user=user)


def _stage(user, request, part):
    if not re.fullmatch(r"[0-9a-f]{32}", request or ""):
        frappe.throw("Invalid device request")
    return _slot(user, f"{request}:{part}")


def _packet(value, size):
    try:
        valid = len(base64.b64decode(value, validate=True)) == size
    except (TypeError, ValueError):
        valid = False
    if not valid:
        frappe.throw("Invalid device request")
    return value


def _read(slot):
    value = frappe.cache.get(slot)
    return value.decode("ascii") if value else None


def _devices(user):
    return json.loads(frappe.db.get_value("Photo Vault", {"user": user}, "devices") or "{}")


def _seen(user, device, name):
    if not re.fullmatch(r"[0-9a-f]{32}", device or ""):
        frappe.throw("Invalid device")
    devices = _devices(user)
    now = frappe.utils.now_datetime()
    known = devices.get(device, {})
    last = known.get("seen")
    name = (name or "")[:60]
    if last and known.get("name") == name and frappe.utils.time_diff_in_seconds(now, last) < LIFETIME:
        return
    devices[device] = {"name": name, "seen": str(now), "first": known.get("first") or last or str(now)}
    recent = sorted(devices.items(), key=lambda item: item[1]["seen"], reverse=True)[:20]
    frappe.db.set_value("Photo Vault", {"user": user}, "devices", json.dumps(dict(recent)), update_modified=False)


@frappe.whitelist(methods=["POST"])
def devices(user: str):
    _slot(user)
    now = frappe.utils.now_datetime()
    return [
        {
            "device": device,
            "name": row["name"],
            "first": row.get("first"),
            "ago": max(0, int(frappe.utils.time_diff_in_seconds(now, row["seen"]))),
        }
        for device, row in _devices(user).items()
    ]


@frappe.whitelist(methods=["POST"])
def ask(user: str, request: str, commit: str, name: str):
    _stage(user, request, "key")
    _packet(commit, 32)
    record = {"id": request, "commit": commit, "name": (name or "")[:60]}
    frappe.cache.set(_slot(user), json.dumps(record), ex=LIFETIME)
    return devices(user)


@frappe.whitelist(methods=["POST"])
def pending(user: str, device: str, name: str):
    _seen(user, device, name)
    record = _read(_slot(user))
    if not record:
        return False
    record = json.loads(record)
    for part in ("key", "opening", "answer"):
        record[part] = _read(_stage(user, record["id"], part))
    return record


@frappe.whitelist(methods=["POST"])
def poll(user: str, request: str):
    return {part: _read(_stage(user, request, part)) for part in ("key", "answer", "by")}


@frappe.whitelist(methods=["POST"])
def send(user: str, request: str, part: str, packet: str, device: str = ""):
    if part not in SIZES:
        frappe.throw("Invalid device request")
    if not (part == "answer" and packet == "denied"):
        _packet(packet, SIZES[part])
    record = _read(_slot(user))
    if not record or json.loads(record)["id"] != request:
        return False
    won = bool(frappe.cache.set(_stage(user, request, part), packet, nx=True, ex=LIFETIME))
    if won and part == "key":
        name = _devices(user).get(device, {}).get("name")
        if name:
            frappe.cache.set(_stage(user, request, "by"), name.encode().hex(), ex=LIFETIME)
    return won
