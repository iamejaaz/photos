"""Opaque file-key wraps for encrypted albums."""

import base64
import hashlib
import json
import secrets
import re

import frappe
from frappe.rate_limiter import rate_limit
from suite import drive as storage

from photos import drive
from photos.api import albums, vault
from photos.api.albums import ALBUM, PUBLIC, AlbumItem, Node
from photos.utils.privacy import impersonating

ITEM = "Photo Album Item"
FIELDS = ["owner", "node", "key_epoch", "key_grants", "key_proofs", "encrypted", "key_title", "pending_shares"]
MAX_WAITING = 50


def _check(condition):
    if not condition:
        raise frappe.PermissionError


def _packet(value, size):
    if isinstance(value, str) and len(value) == 4 * ((size + 2) // 3):
        try:
            decoded = base64.b64decode(value, validate=True)
            if len(decoded) == size and base64.b64encode(decoded).decode() == value:
                return value
        except ValueError:
            pass
    raise frappe.ValidationError("Invalid encrypted album packet")


def _title(value):
    _check(isinstance(value, str) and 56 <= len(value) <= 65536)
    return _packet(value, len(value) * 3 // 4 - value.count("="))


@frappe.whitelist(methods=["POST"])
def rename(album: str, epoch: str, title: str):
    _contributor(album, epoch, "write")
    frappe.db.set_value(ALBUM, album, "key_title", _title(title))
    return True


def _epoch(value):
    if not isinstance(value, str) or not re.fullmatch("[a-f0-9]{32}", value):
        raise frappe.ValidationError("Invalid album version")
    return value


def _owner(album, epoch=None):
    user = vault._user()
    doc = frappe.db.get_value(ALBUM, album, FIELDS, as_dict=True, for_update=True)
    _check(doc and doc.encrypted and doc.owner == user and vault.enrolled(user))
    if epoch is not None:
        _check(doc.key_epoch == epoch)
    return doc


def _active(album, doc):
    grants = json.loads(doc.key_grants or "{}")
    if not grants:
        return {}
    return {
        row.principal: grants[row.principal]
        for row in albums._shares(list(grants), [album])
        if row.principal in grants
    }


def holders(grants):
    users = set()
    for principal, grant in grants.items():
        if principal != PUBLIC:
            users.update(grant if isinstance(grant, dict) else [principal])
    return users


def packet_for(grants, user):
    if user == "Guest":
        return None
    if user in grants:
        return grants[user]
    if any(isinstance(value, dict) for value in grants.values()):
        for principal in albums.own_principals(user)[1:]:
            packet = grants.get(principal, {}).get(user)
            if packet:
                return packet
    return None


def restrict(album, doc, user, access):
    if impersonating():
        return albums.NO_ACCESS
    if doc.owner == user:
        return access | {"upload": 0}
    active = _active(album, doc)
    if packet_for(active, user):
        return access | {"share": 0}
    if PUBLIC not in active or albums.link_closed(album, doc):
        return albums.NO_ACCESS
    access["download"] = int(doc.allow_download)
    return access | {"share": 0, "write": 0, "upload": 0}


@frappe.whitelist(methods=["POST"])
def register(public_key: str, private_key: str):
    user = vault._user()
    fields = ["name", "sharing_key", "private_key", "confirmed_key"]
    row = frappe.db.get_value("Photo Vault", {"user": user}, fields, as_dict=True)
    _check(row)
    if not row.sharing_key:
        row = frappe.db.get_value("Photo Vault", {"user": user}, fields, as_dict=True, for_update=True)
    if not row.sharing_key:
        row.sharing_key = _packet(public_key, 32)
        row.private_key = _packet(private_key, 72)
        frappe.db.set_value("Photo Vault", row.name, {"sharing_key": row.sharing_key, "private_key": row.private_key})
    _check(row.private_key)
    result = {"public_key": row.sharing_key, "private_key": row.private_key}
    if row.confirmed_key != fingerprint(row):
        from nacl.public import PublicKey, SealedBox

        challenge = secrets.token_bytes(32)
        result["challenge"] = base64.b64encode(SealedBox(PublicKey(base64.b64decode(row.sharing_key))).encrypt(challenge)).decode()
        proof = hashlib.sha256(b"photos-confirm:" + challenge).hexdigest()
        frappe.cache.set_value("photos-confirm:" + user + ":" + proof, fingerprint(row), expires_in_sec=300)
    return result


def fingerprint(row):
    return hashlib.sha256((row.sharing_key + row.private_key).encode()).hexdigest()


@frappe.whitelist(methods=["POST"])
def confirm(proof: str):
    user = vault._user()
    _check(re.fullmatch("[a-f0-9]{64}", proof))
    row = frappe.db.get_value("Photo Vault", {"user": user}, ["name", "sharing_key", "private_key"], as_dict=True, for_update=True)
    slot = "photos-confirm:" + user + ":" + proof
    _check(row and row.sharing_key and row.private_key and frappe.cache.get_value(slot) == fingerprint(row))
    frappe.db.set_value("Photo Vault", row.name, "confirmed_key", fingerprint(row))
    frappe.cache.delete_value(slot)
    return True


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=300, seconds=10 * 60, user_based=True)
def lookup(user: str):
    return _sharing_key(user)


def _sharing_key(user):
    _check(vault.enrolled(vault._user()) and user != "Guest" and not user.startswith("$"))
    if not frappe.db.get_value("User", user, "enabled"):
        return ""
    return frappe.db.get_value("Photo Vault", {"user": user}, "sharing_key") or ""


def members(album):
    root = frappe.qb.DocType("Drive Root")
    return (
        frappe.qb.from_(Node).join(AlbumItem)
        .on((AlbumItem.file == Node.name) & (AlbumItem.album == album))
        .join(root).on((root.name == Node.root) & (root.kind == "Personal") & (root.state == "Active"))
        .where((Node.state == "Active") & vault.encrypted_condition(Node, owner=root.user, root=root.name))
        .where((AlbumItem.wrapped_blob == Node.blob) | vault.registered_blob(Node, AlbumItem.wrapped_blob))
        .where(AlbumItem.wrapped_key.notnull())
        .where(albums._visible_to_album())
    )


@frappe.whitelist(methods=["POST"])
def create(title: str, items: dict, epoch: str, is_link: bool = False):
    _check(vault.enrolled(vault._user()))
    album = frappe.get_doc({
        "doctype": ALBUM,
        "title": "Encrypted album",
        "key_title": _title(title),
        "encrypted": 1,
        "key_epoch": _epoch(epoch),
        "is_link": int(is_link),
    }).insert(ignore_permissions=True)
    if items:
        add(album.name, epoch, items)
    return album.name


def _contributor(album, epoch, permission):
    user = vault._user()
    doc = frappe.db.get_value(ALBUM, album, FIELDS, as_dict=True, for_update=True)
    _check(doc and doc.encrypted and doc.key_epoch == epoch and vault.enrolled(user))
    if doc.owner != user:
        _check(packet_for(_active(album, doc), user))
        access = albums.album_access(album)
        _check(access[permission] or (permission == "upload" and access["write"]))


@frappe.whitelist(methods=["POST"])
def add(album: str, epoch: str, items: dict):
    _contributor(album, epoch, "upload")
    if not items:
        return 0
    blobs = dict(
        vault._files()
        .where(Node.name.isin(list(items)))
        .where(albums._visible_to_album())
        .select(Node.name, Node.blob)
        .run()
    )
    _check(set(blobs) == set(items))
    existing = set(frappe.get_all(ITEM, filters={"album": album}, pluck="file"))
    for file in items.keys() - existing:
        frappe.get_doc({
            "doctype": ITEM, "album": album, "file": file, "wrapped_blob": blobs[file],
            "wrapped_key": _packet(items[file], 72),
        }).insert(ignore_permissions=True)
    frappe.db.set_value(ALBUM, album, "modified", frappe.utils.now_datetime())
    return len(items.keys() - existing)


def _items(album):
    return dict(frappe.db.get_values(ITEM, {"album": album}, ["file", "wrapped_key"], for_update=True))


@frappe.whitelist(methods=["POST"])
def owner_state(album: str):
    doc = _owner(album)
    active = _active(album, doc)
    public = active.pop(PUBLIC, None) is not None
    return {"epoch": doc.key_epoch, "title": doc.key_title, "items": _items(album), "recipients": active, "public": public}


@frappe.whitelist(methods=["POST"])
def recipient_keys(album: str):
    return {user: _sharing_key(user) for user in holders(_active(album, _owner(album)))}


@frappe.whitelist(methods=["POST"])
def prove(album: str, epoch: str, proofs: dict):
    doc = _owner(album, epoch)
    _check(set(proofs) <= holders(_active(album, doc)))
    saved = json.loads(doc.key_proofs or "{}") | {user: _packet(proof, 32) for user, proof in proofs.items()}
    frappe.db.set_value(ALBUM, album, "key_proofs", json.dumps(saved), update_modified=False)
    return True


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=60, seconds=10 * 60, user_based=True)
def share(album: str, epoch: str, principal: str, packet: str, proof: str | None = None):
    doc = _owner(album, epoch)
    _check(principal != doc.owner)
    if principal == PUBLIC:
        _check(packet == "")
    else:
        _packet(packet, 80)
        _check(_sharing_key(principal))
    grants = json.loads(doc.key_grants or "{}")
    grants[principal] = packet
    proofs = json.loads(doc.key_proofs or "{}")
    proofs.pop(principal, None)
    if proof and principal != PUBLIC:
        proofs[principal] = _packet(proof, 32)
    drive.grant(doc.node, principal, drive.READ)
    waiting = json.loads(doc.pending_shares or "{}")
    waiting.pop(principal, None)
    frappe.db.set_value(ALBUM, album, {
        "key_grants": json.dumps(grants), "key_proofs": json.dumps(proofs), "pending_shares": json.dumps(waiting),
    })
    return True


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=30, seconds=10 * 60, user_based=True)
def invite(album: str, principal: str, role: int = drive.READ, proof: str | None = None):
    doc = _owner(album)
    role = frappe.utils.cint(role)
    _check(principal != doc.owner and not principal.startswith("$") and role in (drive.READ, drive.UPLOAD))
    _check(frappe.db.get_value("User", principal, "enabled") and "Suite User" in frappe.get_roles(principal))
    _check(not _sharing_key(principal))
    waiting = json.loads(doc.pending_shares or "{}")
    waiting[principal] = {"role": role, "proof": _packet(proof, 72)} if proof else role
    _check(len(waiting) <= MAX_WAITING)
    frappe.db.set_value(ALBUM, album, "pending_shares", json.dumps(waiting))
    return True


@frappe.whitelist(methods=["POST"])
def cancel_invite(album: str, principal: str):
    doc = _owner(album)
    waiting = json.loads(doc.pending_shares or "{}")
    waiting.pop(principal, None)
    frappe.db.set_value(ALBUM, album, "pending_shares", json.dumps(waiting))
    return True


@frappe.whitelist(methods=["POST"])
def invites(album: str | None = None):
    user = vault._user()
    _check(vault.enrolled(user))
    filters = {"owner": user, "encrypted": 1, "pending_shares": ["like", "%@%"]}
    if album:
        filters["name"] = album
    rows = []
    for doc in frappe.get_all(ALBUM, filters=filters, fields=["name", "node", "pending_shares"], limit=200):
        for principal, entry in json.loads(doc.pending_shares or "{}").items():
            entry = entry if isinstance(entry, dict) else {"role": entry, "proof": None}
            person = frappe.db.get_value("User", principal, ["full_name", "user_image", "enabled"], as_dict=True)
            if person and person.enabled:
                rows.append({
                    "album": doc.name, "node": doc.node, "principal": principal, **entry,
                    "name": person.full_name or principal, "image": person.user_image, "ready": bool(_sharing_key(principal)),
                })
    return rows


def _disabled(users):
    return not users or not frappe.db.count("User", {"name": ["in", list(users)], "enabled": 1})


@frappe.whitelist(methods=["POST"])
def revoke(
    album: str, epoch: str, principal: str, new_epoch: str, items: dict, recipients: dict, title: str,
    proofs: dict | None = None,
):
    doc = _owner(album, epoch)
    grants = _active(album, doc)
    _check((not principal or principal in grants) and _epoch(new_epoch) != epoch)
    grants.pop(principal, None)
    kept = set(grants) - {PUBLIC}
    _check(set(recipients) <= kept and set(items) == set(_items(album)))
    for user in kept:
        packet = recipients.get(user)
        if isinstance(grants[user], dict):
            _check(isinstance(packet, dict) and set(packet) <= set(grants[user]) and _disabled(set(grants[user]) - set(packet)))
            grants[user] = {name: _packet(value, 80) for name, value in packet.items()}
        elif packet is None:
            _check(_disabled({user}))
            del grants[user]
            drive.revoke(doc.node, user)
        else:
            grants[user] = _packet(packet, 80)
    for file, wrapped in items.items():
        frappe.db.set_value(ITEM, {"album": album, "file": file}, "wrapped_key", _packet(wrapped, 72))
    if principal:
        drive.revoke(doc.node, principal)
    left = holders(grants)
    proofs = {user: _packet(proof, 32) for user, proof in (proofs or {}).items() if user in left}
    frappe.db.set_value(ALBUM, album, {
        "key_epoch": new_epoch, "key_grants": json.dumps(grants), "key_proofs": json.dumps(proofs), "key_title": _title(title),
    })
    return True


@frappe.whitelist(methods=["POST"], allow_guest=True)
def open_album(album: str):
    albums._require(album, "read")
    doc = frappe.db.get_value(ALBUM, album, FIELDS, as_dict=True)
    _check(doc and doc.encrypted)
    grants = _active(album, doc)
    user = frappe.session.user
    state = {"epoch": doc.key_epoch, "packet": packet_for(grants, user), "public": PUBLIC in grants, "owner": doc.owner == user}
    proof = json.loads(doc.key_proofs or "{}").get(user)
    if state["packet"] and proof:
        state |= {"proof": proof, "owner_user": doc.owner, "owner_key": _sharing_key(doc.owner)}
    return state


def _member_owner(album, node, kind):
    access = albums.album_access(album)
    _check(access["read"] and (kind == "preview" or access["download"]))
    doc = frappe.db.get_value(ALBUM, album, ["encrypted", "owner"], as_dict=True)
    _check(doc and doc.encrypted and kind in ("preview", "original", "live", "screen"))
    rows = members(album).where(Node.name == node).select(Node.owner).run(pluck=True)
    _check(len(rows) == 1)
    return rows[0]


@frappe.whitelist(methods=["GET"], allow_guest=True)
def content(album: str, node: str, kind: str = "preview"):
    with drive.as_user(_member_owner(album, node, kind)):
        if kind == "live":
            return vault._live(node)
        if kind == "screen":
            return vault._screen_copy(node)
        if kind == "original":
            return vault._content(node)
        stream, _ = storage.read_file(node)
    with stream:
        migrated = bool(frappe.db.get_value("Photo Metadata", {"file": node}, "library_keys"))
        return vault._binary(vault._packet(stream, migrated=migrated))


@frappe.whitelist(methods=["POST"], allow_guest=True)
def previews(album: str, nodes: str | list):
    return vault._batch(nodes, lambda node: content(album, node))


@frappe.whitelist(methods=["POST"], allow_guest=True)
def chunks(album: str, node: str):
    with drive.as_user(_member_owner(album, node, "original")):
        return vault._chunks(node)
