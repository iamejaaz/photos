import base64
import hashlib
import io
import json
import mimetypes
import re
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import frappe
from frappe.query_builder.functions import Locate
from frappe.storage import get_driver, put_blob
from frappe.utils import cint, get_datetime
from pypika import Order
from pypika import functions as fn
from suite import drive as storage
from werkzeug.wrappers import Response

from photos import drive
from photos.utils.privacy import impersonating

TITLE = re.compile(r"[a-f0-9]{64}\.penc")
MAX_PREVIEW = 512 * 1024
MAX_SCREEN = 2 * 1024 * 1024
MAX_BATCH = 24
BINARY = "application/octet-stream"
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
STREAM_HEADER = 24
STREAM_CHUNK = 4 * 1024 * 1024 + 17


def _user():
    if frappe.session.user == "Guest" or impersonating():
        raise frappe.PermissionError
    return frappe.session.user


def enrolled(user):
    return bool(user and user != "Guest" and frappe.db.exists("Photo Vault", {"user": user}))


class PlaintextBlocked(frappe.PermissionError):
    pass


def _lock_owner(user):
    # The vault row may not exist yet. Both enrollment and plaintext writes
    # must hold the same existing row until their transaction commits.
    if not frappe.db.get_value("User", user, "name", for_update=True):
        raise PlaintextBlocked("Media owner no longer exists.")


def check_plaintext(user, *, writing=False):
    if writing:
        _lock_owner(user)
        # Read current state even if this transaction already has a snapshot.
        protected = frappe.db.get_value("Photo Vault", {"user": user}, "name", for_update=True)
    else:
        protected = enrolled(user)
    if protected:
        raise PlaintextBlocked("Server-side media writes are unavailable after enabling encryption.")


def register_upload(doc, method=None):
    """Record the node and immutable blob together, never a filename-based ownership claim."""
    if (
        doc.kind != "file"
        or doc.mime != BINARY
        or not doc.blob
        or not TITLE.fullmatch(doc.title or "")
        or doc.owner != frappe.session.user
        or not enrolled(doc.owner)
    ):
        return
    root = drive.personal_root(doc.owner, create=False)
    if not root or doc.root != root or not frappe.db.exists(
        drive.NODE, {"name": doc.parent_node, "parent_node": root, "kind": "folder", "title": drive.LIBRARY_FOLDER}
    ):
        return
    stream, _ = storage.read_file(doc.name)
    with stream:
        preview = _packet(stream, doc.title)
        # A nonempty original needs a secretstream header, a tag and at least one byte.
        if doc.size <= 8 + len(preview) + 24 + 17:
            raise frappe.ValidationError
    waiting = frappe.cache.get_value(_live_cache(doc.owner, doc.title))
    still = waiting and _files().where(frappe.qb.DocType(drive.NODE).name == waiting[0]).select("name").run(pluck=True)
    frappe.get_doc({
        "doctype": "Photo Metadata",
        "file": doc.name,
        "source": "vault:" + doc.blob,
        "live_of": waiting[0] if still else None,
    }).insert(ignore_permissions=True)
    if still:
        _set_live(waiting[0], doc.name, waiting[1])
    frappe.publish_realtime("photos-added", user=doc.owner, after_commit=True)


def registered_blob(node, blob):
    marker = frappe.qb.DocType("Photo Metadata").as_("encrypted_marker")
    return node.name.isin(
        frappe.qb.from_(marker)
        .select(marker.file)
        .where(marker.file == node.name)
        .where((marker.source == fn.Concat("vault:", blob)) |
               (Locate(fn.Concat("|", blob, "|"), marker.version_blobs) > 0))
    )


def encrypted_condition(node, *, root=None, owner=None, shared=False):
    """Use the same owner, root and blob restrictions for the timeline and direct reads."""
    user = owner or _user()
    root = root or drive.personal_root(user, create=False)
    scope = (node.root == (root or "")) & (node.owner == user) & (node.kind == "file") & (node.mime == BINARY)
    marker = frappe.qb.DocType("Photo Metadata").as_("encrypted_marker")
    if shared:
        shared_files = frappe.qb.from_(marker).select(marker.file).where(marker.file_grants.notnull())
        scope |= ((node.owner != user) & node.name.isin(shared_files) & (node.state == "Active") & (node.kind == "file") & (node.mime == BINARY))
    return scope & registered_blob(node, node.blob)


def _files(states=("Active",), *, root=None):
    node = frappe.qb.DocType(drive.NODE)
    return frappe.qb.from_(node).where(node.state.isin(states)).where(encrypted_condition(node, root=root))


@frappe.whitelist(methods=["POST"])
def opened(node: str):
    if not frappe.db.get_value("Photo Metadata", {"file": node, "owner": _user()}, "library_keys"):
        return False
    if not frappe.db.get_value("Photo Vault", {"user": _user()}, "opened_converted"):
        frappe.db.set_value("Photo Vault", {"user": _user()}, "opened_converted", 1)
    return True


@frappe.whitelist(methods=["POST"])
def set_index(node: str, packet: str):
    if len(packet) > 4096 or not re.fullmatch(r"[A-Za-z0-9+/]{56,}={0,2}", packet):
        raise frappe.ValidationError
    filters = {"file": node, "owner": _user(), "source": ["like", "vault:%"], "library_keys": ["is", "not set"]}
    name = frappe.db.get_value("Photo Metadata", filters)
    if not name:
        raise frappe.PermissionError
    frappe.db.set_value("Photo Metadata", name, "owner_index", packet, update_modified=False)


@frappe.whitelist(methods=["POST"])
def set_edits(node: str, packet: str | None = None, taken_on: str | None = None):
    if packet is not None and (len(packet) > 8192 or not re.fullmatch(r"[A-Za-z0-9+/]{56,}={0,2}", packet)):
        raise frappe.ValidationError
    name = frappe.db.get_value("Photo Metadata", {"file": node, "owner": _user()})
    if not name or frappe.db.get_value(drive.NODE, node, "mime") != BINARY:
        raise frappe.PermissionError
    values = {"owner_edits": packet}
    if taken_on:
        values.update(taken_on=get_datetime(taken_on), date_from_file=0)
    frappe.db.set_value("Photo Metadata", name, values, update_modified=False)
    return True


def _screen(node, owner=None):
    table, meta = frappe.qb.DocType(drive.NODE), frappe.qb.DocType("Photo Metadata")
    query = (
        frappe.qb.from_(meta).join(table).on(table.name == meta.file)
        .where(table.name.isin(node)).where(table.mime == BINARY)
        .where(meta.source == fn.Concat("vault:", table.blob))
        .select(meta.name, meta.file, meta.screen)
    )
    if owner:
        query = query.where(table.owner == owner).where(table.state == "Active")
    return query.run(as_dict=True)


@frappe.whitelist(methods=["POST"])
def set_screen(node: str, packet: str):
    try:
        data = base64.b64decode(packet, validate=True) if len(packet) <= MAX_SCREEN * 4 // 3 + 4 else b""
    except ValueError:
        data = b""
    if not 40 < len(data) <= MAX_SCREEN:
        raise frappe.ValidationError
    _access(node)
    rows = _screen([node], _user())
    if not rows:
        raise frappe.PermissionError
    if not rows[0].screen:
        blob = put_blob(io.BytesIO(data), is_private=True, filename=f"{node}.penc")
        frappe.db.set_value("Photo Metadata", rows[0].name, "screen", blob.name, update_modified=False)
    return True


def _screen_copy(node):
    blob = next((row.screen for row in _screen([node])), None)
    file = blob and frappe.db.get_value("File Blob", blob, ["key", "driver"], as_dict=True)
    if not file:
        raise frappe.PermissionError
    with closing(get_driver(file.driver).read(file.key, is_private=True)) as stream:
        return _binary(stream.read())


@frappe.whitelist(methods=["GET"])
def screen(node: str):
    _access(node)
    return _screen_copy(node)


def attach_edits(rows):
    names = [row["name"] for row in rows if row.get("encrypted")]
    if not names:
        return
    ready = {row.file for row in _screen(names) if row.screen}
    for row in rows:
        if row["name"] in ready:
            row["screen"] = 1
    if frappe.session.user == "Guest":
        return
    filters = {"file": ["in", names], "owner": frappe.session.user, "owner_edits": ["is", "set"]}
    edits = dict(frappe.get_all("Photo Metadata", filters=filters, fields=["file", "owner_edits"], as_list=True))
    for row in rows:
        if row.get("encrypted"):
            row["edits"] = edits.get(row["name"])


@frappe.whitelist(methods=["POST"])
def index(edits: int = 0, known: str | None = None):
    node, meta, hidden = (frappe.qb.DocType(doctype) for doctype in (drive.NODE, "Photo Metadata", "Photo Hidden"))
    wanted = meta.owner_index.notnull()
    if frappe.utils.cint(edits):
        wanted = wanted | meta.owner_edits.notnull()
    query = (
        _files()
        .join(meta)
        .on(meta.file == node.name)
        .where(wanted)
        .where(node.name.notin(frappe.qb.from_(hidden).select(hidden.file).where(hidden.user == _user())))
        .orderby(node.content_modified, order=Order.desc)
        .orderby(node.name)
        .select(node.name, node.title, meta.library_keys, meta.owner_index, meta.owner_edits)
    )
    if known is None:
        return query.run()
    rows = query.select(fn.Coalesce(node.content_modified, node.modified)).run()
    digest = hashlib.sha256(frappe.as_json(rows, indent=None).encode()).hexdigest()
    return {"digest": digest, "rows": None if known == digest else rows}


@frappe.whitelist(methods=["POST"])
def status():
    user = _user()
    account = frappe.db.get_value("Photo Vault", {"user": user}, ["envelope", "passkey", "has_password", "recovery_saved", "sharing_key", "private_key", "app_seen", "old_app_seen"], as_dict=True)
    envelope = account.envelope if account else None
    if envelope is not None and not _valid(envelope):
        frappe.throw("Invalid wrapped keys")
    if not envelope and _files().select("name").limit(1).run():
        frappe.throw("Encrypted files exist but their key record is missing. Restore the key record first.")
    level = cint(frappe.get_request_header("X-Photos-App")) if getattr(frappe.local, "request", None) else 0
    seen = "app_seen" if level >= 2 else "old_app_seen"
    now = frappe.utils.now_datetime()
    if account and level and (not account[seen] or frappe.utils.time_diff_in_seconds(now, account[seen]) > 3600):
        frappe.db.set_value("Photo Vault", {"user": user}, seen, now, update_modified=False)
    return {
        "user": user,
        "envelope": envelope,
        "sharing": {"public_key": account.sharing_key, "private_key": account.private_key} if account and account.private_key else None,
        "passkeys": json.loads(account.passkey or "[]") if account else [],
        "password": bool(account and account.has_password),
        "recovery_saved": bool(account and account.recovery_saved),
        "second_way": bool(account and second_way(account)),
    }


def _valid(envelope):
    try:
        data = json.loads(envelope)
        return (
            isinstance(data, dict)
            and set(data) == {"v", "salt", "pass", "recovery"}
            and data["v"] == 3
            and all(
                len(base64.b64decode(data[field], validate=True)) == size
                for field, size in (("salt", 16), ("pass", 72), ("recovery", 72))
            )
        )
    except (ValueError, TypeError):
        return False


MAX_PASSKEYS = 8


def _passkey(packet):
    if not packet or len(packet) > 2048:
        raise frappe.ValidationError
    try:
        data = json.loads(packet)
        if (
            not isinstance(data, dict)
            or set(data) != {"id", "salt", "wrapped"}
            or not re.fullmatch("[A-Za-z0-9_-]{1,1400}", data["id"])
            or len(base64.b64decode(data["salt"], validate=True)) != 32
            or len(base64.b64decode(data["wrapped"], validate=True)) != 72
        ):
            raise frappe.ValidationError
    except (ValueError, TypeError) as error:
        raise frappe.ValidationError from error
    return packet


@frappe.whitelist(methods=["POST"])
def add_passkey(user: str, envelope: str, passkey: str):
    if user != _user():
        raise frappe.PermissionError
    account = frappe.db.get_value("Photo Vault", {"user": user}, ["name", "envelope", "passkey"], as_dict=True, for_update=True)
    if not account or account.envelope != envelope:
        raise frappe.PermissionError
    saved = json.loads(account.passkey or "[]")
    if _passkey(passkey) not in saved:
        if len(saved) >= MAX_PASSKEYS:
            frappe.throw("Remove a passkey before adding another.")
        frappe.db.set_value("Photo Vault", account.name, "passkey", json.dumps([*saved, passkey]))
    return True


@frappe.whitelist(methods=["POST"])
def create(envelope: str, user: str, passkey: str | None = None, password: bool = False):
    if user != _user():
        raise frappe.PermissionError
    if len(envelope) > 512 or not _valid(envelope):
        frappe.throw("Invalid wrapped keys")
    _lock_owner(user)
    if frappe.db.db_type == "postgres":
        # Under PostgreSQL REPEATABLE READ, locking an unchanged user row
        # would still let an older snapshot miss the newly inserted vault.
        # Version the row so a stale worker fails with a serialization error.
        frappe.db.sql('UPDATE "tabUser" SET modified = modified WHERE name = %s', (user,))
    current = status()
    if current["envelope"]:
        frappe.throw("Encryption is already set up. Reload and unlock your photos.")
    frappe.get_doc(
        {
            "doctype": "Photo Vault",
            "user": current["user"],
            "envelope": envelope,
            "passkey": json.dumps([_passkey(passkey)]) if passkey else None,
            "has_password": int(bool(password)),
        }
    ).insert(ignore_permissions=True)
    return current["user"]


@frappe.whitelist(methods=["POST"])
def rewrap(user: str, previous: str, envelope: str, keep_passkey: bool = False):
    if user != _user() or len(envelope) > 512 or not _valid(envelope):
        raise frappe.PermissionError
    row = frappe.db.get_value("Photo Vault", {"user": user}, ["name", "envelope"], as_dict=True, for_update=True)
    if not row or row.envelope not in (previous, envelope):
        raise frappe.PermissionError
    if json.loads(row.envelope)["recovery"] != json.loads(envelope)["recovery"]:
        raise frappe.PermissionError
    if row.envelope != envelope:
        values = {"envelope": envelope, "has_password": 1}
        if not keep_passkey:
            values["passkey"] = None
        frappe.db.set_value("Photo Vault", row.name, values)
    return True


@frappe.whitelist(methods=["POST"])
def saved_recovery():
    frappe.db.set_value("Photo Vault", {"user": _user()}, "recovery_saved", 1)
    return True


@frappe.whitelist(methods=["POST"])
def saved_password(envelope: str):
    frappe.db.set_value("Photo Vault", {"user": _user(), "envelope": envelope}, "has_password", 1)
    return True


def second_way(account):
    return bool(account.has_password or account.recovery_saved or json.loads(account.passkey or "[]"))


def _titles(names, limit):
    names = json.loads(names) if isinstance(names, str) else names
    if len(names) > limit or not all(isinstance(name, str) and TITLE.fullmatch(name) for name in names):
        frappe.throw("Invalid encrypted filenames")
    return names


@frappe.whitelist(methods=["POST"])
def missing(names: list[str] | str):
    names = _titles(names, 2000)
    if not names:
        return []
    node = frappe.qb.DocType(drive.NODE)
    found = _files().where(node.title.isin(names)).select(node.title).run(pluck=True)
    return sorted(set(names) - set(found))


@frappe.whitelist(methods=["POST"])
def converted():
    node, meta = frappe.qb.DocType(drive.NODE), frappe.qb.DocType("Photo Metadata")
    rows = (
        _files()
        .join(meta)
        .on(meta.file == node.name)
        .where(meta.library_keys.notnull())
        .where(meta.live_video.isnull())
        .select(node.name, node.title, node.size, fn.Coalesce(node.content_modified, node.creation))
        .run()
    )
    return [[name, title, size, int(taken.timestamp() * 1000)] for name, title, size, taken in rows]


@frappe.whitelist(methods=["POST"])
def library(start: int = 0, title: str | None = None):
    node = frappe.qb.DocType(drive.NODE)
    meta = frappe.qb.DocType("Photo Metadata")
    if title is not None and not TITLE.fullmatch(title):
        frappe.throw("Invalid encrypted filename")
    query = _files()
    if title is not None:
        query = query.where(node.title == title)
    return (
        query.left_join(meta)
        .on(meta.file == node.name)
        .select(node.name, node.title, meta.live_video)
        .orderby(node.creation, node.name, order=Order.desc)
        .offset(max(0, cint(start)))
        .limit(48)
        .run(as_dict=True)
    )


def _live_cache(user, title):
    return f"photos_live:{user}:{title}"


def _set_live(still, clip, packet):
    frappe.db.set_value("Photo Metadata", still, {"live_video": clip, "live_key": packet}, update_modified=False)


@frappe.whitelist(methods=["POST"])
def pair(still: str, clip: str, packet: str):
    user = _user()
    if not TITLE.fullmatch(clip) or not re.fullmatch(r"[A-Za-z0-9+/]{96}", packet):
        raise frappe.ValidationError
    _lock_owner(user)
    node = frappe.qb.DocType(drive.NODE)
    if not _files().where(node.name == still).select(node.name).run():
        raise frappe.PermissionError
    fields = ["live_video", "live_of", "library_keys"]
    photo = frappe.db.get_value("Photo Metadata", still, fields, as_dict=True, for_update=True)
    if photo.live_of or photo.library_keys:
        return True
    stored = _files().where(node.title == clip).select(node.name).limit(1).run(pluck=True)
    if photo.live_video:
        if stored == [photo.live_video]:
            _set_live(still, stored[0], packet)
        return True
    if not stored:
        frappe.cache.set_value(_live_cache(user, clip), [still, packet], expires_in_sec=86400)
        return False
    video = frappe.db.get_value("Photo Metadata", stored[0], fields, as_dict=True, for_update=True)
    used = any(
        frappe.db.exists(doctype, {field: stored[0]})
        for doctype, field in (("Photo Album Item", "file"), ("Photo Hidden", "file"), (drive.FAVOURITE, "node"))
    )
    if not (used or video.live_of or video.live_video or stored[0] == still):
        frappe.db.set_value("Photo Metadata", stored[0], "live_of", still, update_modified=False)
        _set_live(still, stored[0], packet)
    return True


def _packet(stream, title=None, *, migrated=False):
    header = stream.read(8)
    length = int.from_bytes(header[4:], "big")
    # Hex ID, wrapped file key and encrypted preview (nonce + MAC).
    if len(header) != 8 or header[:4] != (b"PHS2" if migrated else b"PHS1") or not 176 <= length <= MAX_PREVIEW:
        raise frappe.ValidationError
    data = stream.read(length)
    if len(data) != length or not re.fullmatch(rb"[a-f0-9]{64}", data[:64]):
        raise frappe.ValidationError
    if title and data[:64] != title[:64].encode("ascii"):
        raise frappe.ValidationError
    return data


def _access(node):
    if not isinstance(node, str) or not node:
        raise frappe.PermissionError
    table = frappe.qb.DocType(drive.NODE)
    user = _user()
    query = (frappe.qb.from_(table).where(table.name == node).where(table.state.isin(("Active", "Trashed")))
             .where(encrypted_condition(table, shared=True)))
    owners = query.select(table.owner).run(pluck=True)
    if not owners:
        raise frappe.PermissionError
    owner = owners[0]
    meta = frappe.db.get_value("Photo Metadata", {"file": node}, ["live_of", "library_keys", "file_grants"], as_dict=True)
    hidden = frappe.db.exists("Photo Hidden", {"user": owner, "file": ["in", [node, meta.live_of or node]]})
    if owner != user:
        packet = json.loads(meta.file_grants or "{}").get(user)
        if hidden or not packet or not drive.can(node):
            raise frappe.PermissionError
        return packet
    if hidden:
        from photos.api.hidden import _require_unlocked

        _require_unlocked()
    return meta.library_keys


def _binary(data):
    return Response(data, mimetype=BINARY, headers=PRIVATE)


def _content(node):
    request = getattr(frappe.local, "request", None)
    if request and request.headers.get("Range"):
        response = drive.stream(node, as_attachment=True)
        response.headers.update(PRIVATE)
        return response
    stream, _ = storage.read_file(node)
    response = _binary(iter(lambda: stream.read(256 * 1024), b""))
    response.call_on_close(stream.close)
    return response


def _read_macs(node, blob):
    file = frappe.db.get_value("File Blob", blob, ["key", "driver", "file_size"], as_dict=True)
    migrated = bool(frappe.db.get_value("Photo Metadata", {"file": node}, "library_keys"))
    stream, _ = storage.read_file(node)
    with stream:
        start = 8 + len(_packet(stream, migrated=migrated)) + STREAM_HEADER
        header = stream.read(STREAM_HEADER)
        ends = [min(at + STREAM_CHUNK, file.file_size) for at in range(start, file.file_size, STREAM_CHUNK)]
        if stream.seekable():
            macs = []
            for end in ends:
                stream.seek(end - 16)
                macs.append(stream.read(8))
        else:
            driver = get_driver(file.driver)

            def read(end):
                with closing(driver.read_range(file.key, end - 16, end - 9, is_private=True)) as part:
                    return part.read()

            with ThreadPoolExecutor(8) as pool:
                macs = list(pool.map(read, ends))
    if len(header) != STREAM_HEADER or not macs or any(len(mac) != 8 for mac in macs):
        raise frappe.ValidationError
    return {
        "blob": blob,
        "header": base64.b64encode(header).decode(),
        "macs": base64.b64encode(b"".join(macs)).decode(),
    }


def _chunks(node):
    blob = frappe.db.get_value(drive.NODE, node, "blob")
    saved = json.loads(frappe.db.get_value("Photo Metadata", {"file": node}, "chunk_macs") or "{}")
    if saved.get("blob") != blob:
        saved = _read_macs(node, blob)
        frappe.db.set_value("Photo Metadata", {"file": node}, "chunk_macs", json.dumps(saved), update_modified=False)
    return {"header": saved["header"], "macs": saved["macs"]}


@frappe.whitelist(methods=["GET"])
def preview(node: str):
    keys = _access(node)
    stream, _ = storage.read_file(node)
    with stream:
        response = _binary(_packet(stream, migrated=bool(keys)))
        if keys:
            response.headers["X-Photos-Keys"] = keys
            response.headers["Access-Control-Expose-Headers"] = "X-Photos-Keys"
        return response


def _batch(nodes, read, about=None):
    nodes = frappe.parse_json(nodes)
    if not isinstance(nodes, list) or not 0 < len(nodes) <= MAX_BATCH or not all(isinstance(node, str) for node in nodes):
        frappe.throw("Invalid files")
    parts = []
    for node in dict.fromkeys(nodes):
        try:
            response = read(node)
        except (frappe.PermissionError, frappe.ValidationError, OSError):
            frappe.clear_last_message()
            continue
        data = response.get_data()
        head = {"name": node, "size": len(data), "keys": response.headers.get("X-Photos-Keys"), **(about or {}).get(node, {})}
        head = json.dumps(head).encode()
        parts += [len(head).to_bytes(4, "big"), head, data]
    return _binary(b"".join(parts))


@frappe.whitelist(methods=["POST"])
def previews(nodes: str | list):
    return _batch(nodes, preview)


@frappe.whitelist(methods=["POST"])
def proofs(names: list[str] | str):
    names = _titles(names, MAX_BATCH)
    node = frappe.qb.DocType(drive.NODE)
    rows = _files().where(node.title.isin(names or [""])).select(node.name, node.title, node.size).run()
    about = {name: {"title": title, "stored": size} for name, title, size in rows[:MAX_BATCH]}
    return _batch(list(about), preview, about) if about else _binary(b"")


def _companion(node):
    clip = frappe.db.get_value("Photo Metadata", {"file": node}, "live_video")
    if not clip or not frappe.db.exists("Photo Metadata", {"file": clip, "live_of": node}):
        raise frappe.PermissionError
    return clip


def _live(node):
    response = original(_companion(node))
    packet = frappe.db.get_value("Photo Metadata", {"file": node}, "live_key")
    if packet:
        response.headers["X-Photos-Live"] = packet
        response.headers["Access-Control-Expose-Headers"] = "X-Photos-Live"
    return response


@frappe.whitelist(methods=["GET"])
def live(node: str):
    _access(node)
    with drive.as_user(drive.owner_of(node)):
        return _live(node)


@frappe.whitelist(methods=["GET"])
def original(node: str):
    _access(node)
    return _content(node)


@frappe.whitelist(methods=["POST"])
def chunks(node: str):
    _access(node)
    return _chunks(node)


PLAINTEXT_METHODS = {
    "photos.api.collect.upload",
    "photos.api.google.import_picked",
    "photos.api.takeout.create_import",
    "photos.api.takeout.start_import",
    "photos.api.photos.save_to_library",
    "photos.api.edit.trim_video",
    "photos.api.edit.export_frame",
    "photos.api.edit.create_animation",
    "photos.api.movies.create_movie",
}


def guard_upload():
    request = getattr(frappe.local, "request", None)
    if not request:
        return
    path = request.path.rstrip("/")
    method = frappe.form_dict.get("cmd") or path.partition("/method/")[2].partition("/")[0]
    if not isinstance(method, str):
        method = ""
    if method in PLAINTEXT_METHODS and enrolled(frappe.session.user):
        frappe.throw("This operation would expose unencrypted media.", frappe.PermissionError)
    if request.method != "POST":
        return
    if path != "/api/suite/drive/uploads" and method != "suite.drive.http.routes.upload_create":
        return
    fields = frappe.form_dict
    parent = fields.get("parent_node")
    if not isinstance(parent, str) or not parent:
        return
    title = fields.get("filename")
    if not isinstance(title, str):
        return
    encrypted = title.lower().endswith(".penc")
    mime = fields.get("mime")
    inferred = mimetypes.guess_file_type(title)[0] or ""
    if not encrypted and not any(
        value.lower().startswith(("image/", "video/")) for value in (mime, inferred) if isinstance(value, str)
    ):
        return
    row = frappe.db.get_value(drive.NODE, parent, ["title", "parent_node", "root", "owner"], as_dict=True)
    if not row or row.title != drive.LIBRARY_FOLDER or row.parent_node != row.root:
        return
    if drive.personal_root(row.owner, create=False) != row.root:
        return
    protected = enrolled(row.owner)
    if not protected and not encrypted:
        return
    if (
        row.owner != _user()
        or not TITLE.fullmatch(title)
        or fields.get("mime") != BINARY
        or fields.get("replaces")
        or not protected
    ):
        frappe.throw("Use an updated Photos client to upload encrypted media.", frappe.PermissionError)
