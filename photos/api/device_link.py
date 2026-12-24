"""Short-lived relay. The linking secret is transferred directly between devices."""

import base64
import re

import frappe

from photos.api.vault import _user


def _slot(link_id, user):
    if user != _user() or not re.fullmatch(r"[0-9a-f]{64}", link_id):
        raise frappe.PermissionError
    return frappe.cache.make_key(f"photos:device-link:{link_id}", user=user)


@frappe.whitelist(methods=["POST"])
def offer(link_id: str, user: str, packet: str):
    slot = _slot(link_id, user)
    if len(packet) != 96 or len(base64.b64decode(packet, validate=True)) != 72:
        frappe.throw("Invalid device link")
    if not frappe.cache.set(slot, packet, nx=True, ex=300):
        frappe.throw("Could not create device link")
    return True


@frappe.whitelist(methods=["POST"])
def claim(link_id: str, user: str):
    packet = frappe.cache.getdel(_slot(link_id, user))
    if not packet:
        frappe.throw("Device link expired or already used")
    return packet.decode("ascii")


@frappe.whitelist(methods=["POST"])
def status(link_id: str, user: str):
    return frappe.cache.get(_slot(link_id, user)) is not None
