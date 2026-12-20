import base64
import binascii
import json
import re

import frappe
from frappe.utils import cint
from suite import drive as storage
from werkzeug.wrappers import Response

from photos import drive
from photos.utils.privacy import impersonating

TITLE = re.compile(r"[a-f0-9]{64}\.penc")
MAX_PREVIEW = 512 * 1024


def _user():
    if frappe.session.user == "Guest" or impersonating():
        raise frappe.PermissionError
    return frappe.session.user


def _files():
    return {
        "root": drive.personal_root(_user(), create=False) or "",
        "kind": "file",
        "state": "Active",
        "title": ["like", "%.penc"],
    }


@frappe.whitelist(methods=["POST"])
def status():
    user = _user()
    envelope = frappe.db.get_value("Photo Vault", {"user": user}, "envelope")
    if not envelope and frappe.db.exists(drive.NODE, _files()):
        frappe.throw("Encrypted files exist but their key record is missing. Restore the key record first.")
    return {"user": user, "envelope": envelope}


def _valid(envelope):
    try:
        data = json.loads(envelope)
        return (
            isinstance(data, dict)
            and set(data) == {"v", "salt", "pass", "recovery"}
            and data["v"] == 1
            and all(
                len(base64.b64decode(data[field], validate=True)) == size
                for field, size in (("salt", 16), ("pass", 60), ("recovery", 60))
            )
        )
    except (ValueError, TypeError, binascii.Error):
        return False


@frappe.whitelist(methods=["POST"])
def create(envelope: str, user: str):
    if user != _user():
        raise frappe.PermissionError
    if len(envelope) > 512 or not _valid(envelope):
        frappe.throw("Invalid wrapped keys")
    current = status()
    if current["envelope"]:
        frappe.throw("Encryption is already set up. Reload and unlock your photos.")
    frappe.get_doc(
        {"doctype": "Photo Vault", "user": current["user"], "envelope": envelope}
    ).insert(ignore_permissions=True)
    return current["user"]


@frappe.whitelist(methods=["POST"])
def missing(names: list[str] | str):
    names = json.loads(names) if isinstance(names, str) else names
    if len(names) > 2000 or not all(isinstance(name, str) and TITLE.fullmatch(name) for name in names):
        frappe.throw("Invalid encrypted filenames")
    if not names:
        return []
    found = frappe.get_all(drive.NODE, filters={**_files(), "title": ["in", names]}, pluck="title")
    return sorted(set(names) - set(found))


@frappe.whitelist(methods=["POST"])
def library(start: int = 0):
    return frappe.get_all(
        drive.NODE,
        filters=_files(),
        fields=["name", "title"],
        order_by="creation desc, name desc",
        start=max(0, cint(start)),
        page_length=48,
    )


def _packet(stream):
    header = stream.read(8)
    length = int.from_bytes(header[4:], "big")
    if len(header) != 8 or header[:4] != b"PHE1" or not 28 <= length <= MAX_PREVIEW:
        raise frappe.ValidationError
    data = stream.read(length)
    if len(data) != length:
        raise frappe.ValidationError
    return data


@frappe.whitelist(methods=["GET"])
def preview(node: str):
    if not frappe.db.exists(drive.NODE, {**_files(), "name": node}):
        raise frappe.PermissionError
    stream, _ = storage.read_file(node)
    with stream:
        packet = _packet(stream)
    return Response(packet, mimetype="application/octet-stream", headers={"Cache-Control": "private, no-store"})
