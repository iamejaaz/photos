"""Run with bench execute photos.patches.encrypt_library.execute. Dry run by default.

apply=True converts. cleanup=True, in a later run, deletes the readable originals."""

import base64
import hashlib
import json
import os
import shutil
from contextlib import contextmanager
from pathlib import Path
from collections import Counter
from io import BytesIO
from tempfile import NamedTemporaryFile, TemporaryFile
from zoneinfo import ZoneInfo

import frappe
from frappe.storage import gc, get_driver, put_blob
from nacl import bindings as sodium
from nacl.public import PublicKey, SealedBox
from suite.drive._core.nodes import update
from suite.drive._core.quota import admit
from suite.drive._core.versions import read_version
from suite.drive.framework import principals_for

from photos import drive
from photos.api import album_keys, albums, vault
from photos.utils import formats
from photos.utils.cleanup import forget_blobs

CHUNK = 4194304
SUPPORTED = {
    "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif", "image/avif",
    "image/tiff", "image/bmp", "image/jpg", "image/heic-sequence", "image/heif-sequence", "image/x-adobe-dng",
    "image/dng", "video/x-m4v", "video/mpeg", "video/3gpp", "video/3gpp2", "video/x-msvideo", "video/mp2t",
    "video/mp4", "video/quicktime", "video/webm", "video/x-matroska",
}
FINAL = sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL
ALBUM = "Photo Album"
ITEM = "Photo Album Item"


def _b64(data):
    return base64.b64encode(data).decode()


def _seal(key, data, context):
    nonce = os.urandom(24)
    return nonce + sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(data, ("PHS1:" + context).encode(), nonce, key)


def _recipient(user):
    record = frappe.db.get_value("Photo Vault", {"user": user}, ["sharing_key", "private_key", "confirmed_key"], as_dict=True)
    if not record or not record.sharing_key or not record.private_key:
        return None
    if record.confirmed_key != album_keys.fingerprint(record):
        return None
    return SealedBox(PublicKey(base64.b64decode(record.sharing_key, validate=True)))


def _preview(row, path):
    duration = 0
    if row.mime.startswith("video/"):
        import av

        with av.open(str(path)) as media:
            track = media.streams.video[0]
            duration = float(track.duration * track.time_base) if track.duration else media.duration / av.time_base
        image = formats.video_frame(path, 0)
        if not image or duration <= 0:
            raise ValueError("Missing video preview")
    else:
        image = formats.open_image(path, row.title, 512 if row.width and row.height else None)
    with image:
        width, height = image.size if duration or not (row.width and row.height) else (row.width, row.height)
        image.thumbnail((512, 512))
        thumb = BytesIO()
        image.convert("RGB").save(thumb, "JPEG", quality=80)
    taken = frappe.utils.get_datetime(row.taken).replace(tzinfo=ZoneInfo(frappe.utils.get_system_timezone()))
    data = dict(name=row.title, size=row.size, mime=row.mime, width=width, height=height, duration=duration,
                date=int(taken.timestamp() * 1000), thumb=_b64(thumb.getvalue()))
    if row.motion_photo:
        offset = formats.motion_offset(path.read_bytes())
        if not offset:
            raise ValueError("Missing embedded motion clip")
        data["motionOffset"] = offset
    if row.live_video:
        data["live"] = row.clip
    if row.version_key:
        data["versionKey"] = row.version_key
    if row.details:
        data["ownerInfo"] = row.details
    if row.description:
        data["description"] = row.description
    return json.dumps(data, separators=(",", ":")).encode()


@contextmanager
def _source(row):
    if row.seq:
        with read_version(principals_for(row.owner), row.name, row.seq) as stream, NamedTemporaryFile() as tmp:
            shutil.copyfileobj(stream, tmp)
            tmp.flush()
            yield Path(tmp.name)
    else:
        with formats.source(row) as path:
            yield path


def _store(row, file_key):
    identity = os.urandom(32).hex()
    title = identity + ".penc"
    stream_key = file_key
    if row.seq:
        stream_key = os.urandom(32)
        row.version_key = _b64(_seal(file_key, stream_key, "version:" + identity))
    with _source(row) as path, TemporaryFile() as out:
        info = _preview(row, path)
        preview = _seal(file_key, info, "preview:" + identity)
        header = identity.encode() + bytes(72) + preview
        if len(header) > vault.MAX_PREVIEW:
            raise ValueError("Preview too large")
        out.write(b"PHS2" + len(header).to_bytes(4, "big") + header)
        state = sodium.crypto_secretstream_xchacha20poly1305_state()
        out.write(sodium.crypto_secretstream_xchacha20poly1305_init_push(state, stream_key))
        with path.open("rb") as src:
            while chunk := src.read(CHUNK):
                tag = FINAL if src.tell() == row.size else 0
                out.write(sodium.crypto_secretstream_xchacha20poly1305_push(state, chunk, tag=tag))
        out.seek(0)
        blob = put_blob(out, is_private=True, filename=title)
    with get_driver(blob.driver).read(blob.key, is_private=True) as stream:
        packet = vault._packet(stream, title, migrated=True)
        decoded = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
            packet[160:], ("PHS1:preview:" + identity).encode(), packet[136:160], file_key
        )
        if decoded != info or packet != header:
            raise ValueError("Preview verification failed")
        pull = sodium.crypto_secretstream_xchacha20poly1305_state()
        sodium.crypto_secretstream_xchacha20poly1305_init_pull(pull, stream.read(24), stream_key)
        digest = hashlib.sha256()
        remaining = row.size
        while remaining:
            count = min(CHUNK, remaining)
            clear, tag = sodium.crypto_secretstream_xchacha20poly1305_pull(pull, stream.read(count + 17))
            remaining -= count
            if len(clear) != count or tag != (0 if remaining else FINAL):
                raise ValueError("Incomplete media")
            digest.update(clear)
        if stream.read(1) or digest.hexdigest() != frappe.db.get_value("File Blob", row.blob, "checksum"):
            raise ValueError("Original verification failed")
    return title, blob


def _sources(user):
    from photos.api.photos import Container, Metadata, Node, media_base, taken

    library = drive.library_folder(user)
    return (media_base(shared=False, hidden=None, archived=None, companions=True)
            .where(Node.owner == user).where((Container.name == library) | (Container.parent_node == library))
            .where(Container.state == "Active")
            .select(Node.name, Node.owner, Node.root, Node.blob, Node.title, Node.mime, Node.size, Node.parent_node,
                    Metadata.live_video, Metadata.live_of, Metadata.width, Metadata.height, Metadata.motion_photo, Metadata.modified.as_("revision"), Metadata.description, Metadata.edited_from, Metadata.copied_blob, taken.as_("taken"))
            .run(as_dict=True))


def _groups(rows):
    by_file = {r.name: r for r in rows}
    albums = {}
    for item in frappe.get_all(ITEM, filters={"file": ["in", list(by_file)]}, fields=["file", "album"]):
        albums.setdefault(item.file, set()).add(item.album)
    members = {}
    for file, names in albums.items():
        for name in names:
            members.setdefault(name, set()).add(file)
    pairs = {}
    for row in rows:
        for peer in (row.live_video, row.live_of):
            if peer:
                pairs.setdefault(row.name, set()).add(peer)
                pairs.setdefault(peer, set()).add(row.name)
    rules = {}
    for album in frappe.get_all(ALBUM, filters={"owner": ["in", list({r.owner for r in rows})], "auto_people": ["is", "set"]},
                                fields=["name", "auto_people"]):
        for person in json.loads(album.auto_people):
            rules.setdefault(person, set()).add(album.name)
    if rules:
        for face in frappe.get_all("Photo Face", filters={"file": ["in", list(by_file)], "person": ["in", list(rules)]},
                                   fields=["file", "person"]):
            for album in rules[face.person]:
                albums.setdefault(face.file, set()).add(album)
                members.setdefault(album, set()).add(face.file)
    while by_file:
        first, row = by_file.popitem()
        files, group, todo = [row], set(), [first]
        while todo:
            node = todo.pop()
            for peer in pairs.get(node, ()):
                if peer in by_file:
                    files.append(by_file.pop(peer))
                    todo.append(peer)
            for name in albums.get(node, set()) - group:
                group.add(name)
                for file in members[name]:
                    if file in by_file:
                        files.append(by_file.pop(file))
                        todo.append(file)
        yield files, group


class Deferred(Exception):
    pass


def _recipients(node, owner, *, public=False):
    recipients = {}
    for grant in frappe.db.get_values(drive.GRANT, {"node": node}, ["principal", "role", "expires_on"], as_dict=True, for_update=True):
        if grant.expires_on and frappe.utils.get_datetime(grant.expires_on) <= frappe.utils.now_datetime():
            continue
        if grant.role < drive.READ or grant.principal == owner:
            continue
        if public and grant.principal == albums.PUBLIC:
            recipients[albums.PUBLIC] = None
            continue
        if grant.principal.startswith("$GROUP:"):
            users = frappe.get_all("User Group Member", filters={
                "parenttype": "User Group", "parent": grant.principal.removeprefix("$GROUP:")
            }, pluck="user")
        elif grant.principal == albums.GENERAL:
            users = frappe.get_all("User", filters={"enabled": 1, "name": ["not in", ["Guest", "Administrator"]]},
                                   pluck="name")
        elif grant.principal.startswith("$"):
            raise Deferred("drive_link")
        else:
            users = [grant.principal]
        for user in set(users) - {owner}:
            recipient = _recipient(user)
            if not recipient:
                raise Deferred("recipient_key")
            if public and grant.principal.startswith("$"):
                recipients.setdefault(grant.principal, {})[user] = recipient
            else:
                recipients[user] = recipient
    return recipients


def _albums(user, group, names):
    plans = []
    for name in sorted(group):
        album = frappe.db.get_value(ALBUM, name, ["name", "node", "owner", "title", "encrypted", "auto_people",
                                                  "is_link", "description"], as_dict=True, for_update=True)
        if not album or (user and album.owner != user) or album.encrypted:
            raise Deferred("unavailable_album")
        items = frappe.db.get_values(ITEM, {"album": name}, ["name", "file"], as_dict=True, for_update=True)
        if not items or any(item.file not in names for item in items):
            raise Deferred("mixed_album")
        recipients = _recipients(album.node, album.owner, public=True)
        owner = _recipient(album.owner)
        if not owner:
            raise Deferred("album_owner_key")
        people = []
        for person in json.loads(album.auto_people or "[]"):
            profile = frappe.db.get_value("Photo Person", {"name": person, "owner": album.owner},
                                          ["person_name", "centroid"], as_dict=True, for_update=True)
            if (not profile or not profile.centroid or len(base64.b64decode(profile.centroid, validate=True)) != 2048
                    or not frappe.db.exists("Photo Face", {"person": person, "embedder": "auraface-v1"})):
                raise Deferred("missing_profile")
            people.append(profile)
        if people:
            rule = json.dumps({"album": name, "people": people}, separators=(",", ":")).encode()
            album.people_rule = _b64(owner.encrypt(rule))
        plans.append((album, items, recipients, owner))
    return plans


def _convert_album(plan, keys):
    album, items, recipients, owner = plan
    key = os.urandom(32)
    epoch = "m:" + _b64(owner.encrypt(key))
    for item in items:
        blob, secret = keys[item.file]
        wrapped = _seal(key, secret, "album-file:" + epoch + ":" + item.file)
        frappe.db.set_value(ITEM, item.name, {"wrapped_blob": blob, "wrapped_key": _b64(wrapped)})
    title = album.title
    if album.description:
        title = "\0" + json.dumps([title, album.description], ensure_ascii=False)
    grants = {}
    for principal, box in recipients.items():
        if isinstance(box, dict):
            grants[principal] = {user: _b64(member.encrypt(key)) for user, member in box.items()}
        else:
            grants[principal] = _b64(box.encrypt(key)) if box else ""
    frappe.db.set_value(ALBUM, album.name, {
        "encrypted": 1, "title": "Encrypted album", "key_epoch": epoch, "description": None,
        "key_title": _b64(_seal(key, title.encode(), "album-title:" + epoch)),
        "key_grants": json.dumps(grants), "people_rule": album.people_rule, "auto_people": None,
    })
    frappe.db.set_value(drive.NODE, album.node, "title", "Album " + album.name)


def _history(row):
    versions = frappe.db.get_values("Drive Node Version", {"node": row.name},
                                    ["name", "seq", "blob", "size"], as_dict=True, for_update=True)
    for version in versions:
        mime = frappe.db.get_value("File Blob", version.blob, "mime_type")
        if mime not in SUPPORTED or not version.size:
            raise Deferred("unsupported_version")
        version.mime = mime
    return versions


def _versions(row, secret, old):
    converted = []
    for version in _history(row):
        source = frappe._dict(row, seq=version.seq, blob=version.blob, size=version.size,
                              mime=version.mime, live_video=None, motion_photo=None)
        _, blob = _store(source, secret)
        admit(row.root, blob.file_size - version.size)
        frappe.db.set_value("Drive Node Version", version.name, {"blob": blob.name, "size": blob.file_size},
                            update_modified=False)
        old.append(version.blob)
        converted.append(blob.name)
    return "|" + "|".join(converted) + "|" if converted else None


def _owner_info(row, collection):
    fields = ["taken_on", "date_from_file", "camera", "latitude", "longitude", "place", "country",
              "labels", "things", "text", "phash", "embedding", "edited_from"]
    metadata = frappe.db.get_value("Photo Metadata", {"file": row.name}, fields, as_dict=True) or {}
    details = {key: value for key, value in metadata.items() if value not in (None, "")}
    faces = frappe.get_all("Photo Face", filters={"file": row.name},
                           fields=["person", "x", "y", "width", "height", "timestamp", "score", "quality",
                                   "embedding", "embedder", "not_a_face"])
    if faces:
        for face in faces:
            if face.person:
                face.person_name = frappe.db.get_value("Photo Person", {"name": face.person, "owner": row.owner}, "person_name")
        details["faces"] = faces
    if details:
        data = json.dumps(details, default=str, separators=(",", ":"), ensure_ascii=False).encode()
        packet = _seal(collection, data, "details:" + row.name)
        if sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
            packet[24:], ("PHS1:details:" + row.name).encode(), packet[:24], collection
        ) != data:
            raise ValueError("Metadata verification failed")
        return _b64(packet)


def _owner_index(row, collection):
    fields = ["place", "latitude", "longitude", "camera", "things"]
    index = {key: value for key, value in (frappe.db.get_value("Photo Metadata", {"file": row.name}, fields, as_dict=True) or {}).items()
             if value not in (None, "", 0)}
    faces = frappe.get_all("Photo Face", filters={"file": row.name, "not_a_face": 0, "person": ["is", "set"]},
                           fields=["person", "x", "y", "width", "height"])
    people = {person.name: person for person in frappe.get_all(
        "Photo Person", filters={"name": ["in", [face.person for face in faces] or [""]], "owner": row.owner},
        fields=["name", "person_name", "hidden"])}
    faces = [{"p": face.person, "n": people[face.person].person_name, "h": people[face.person].hidden,
              "b": [round(face[key], 4) for key in ("x", "y", "width", "height")]}
             for face in faces if face.person in people]
    if faces:
        index["faces"] = faces
    if index:
        data = json.dumps(index, default=str, separators=(",", ":"), ensure_ascii=False).encode()
        return _b64(_seal(collection, data, "index:" + row.name))


def _replace(user, row, keys, collection, sealed):
    from photos.smart.faces import recompute

    secret = os.urandom(32)
    row.details = _owner_info(row, collection)
    index = _owner_index(row, collection)
    if row.live_video:
        row.clip = _b64(_seal(secret, keys[row.live_video][1], "live:" + row.name))
    title, blob = _store(row, secret)
    wrapped = _seal(collection, secret, "library:" + row.name)
    grants = {}
    if row.recipients:
        shared = os.urandom(32)
        packet = _b64(_seal(shared, secret, "library:" + row.name))
        grants = {user: _b64(box.encrypt(shared)) + "." + packet for user, box in row.recipients.items()}
    old = [row.blob] + frappe.db.get_values("Drive Node Preview", {"node": row.name}, "blob", pluck=True, for_update=True)
    history = _versions(row, secret, old)
    update(principals_for(user), row.name, blob=blob.name, size=blob.file_size, mime=blob.mime_type,
           content_modified=row.taken, _bound_parent=row.parent_node, _keep_old_head=False)
    frappe.db.set_value(drive.NODE, row.name, "title", title)
    people = frappe.get_all("Photo Face", filters={"file": row.name}, pluck="person", distinct=True)
    frappe.db.delete("Photo Face", {"file": row.name})
    for person in filter(None, people):
        recompute(person)
    frappe.db.delete("Photo Metadata", {"file": row.name})
    frappe.db.sql("""insert into `tabPhoto Metadata`
        (name, file, owner, creation, modified, modified_by, source, library_keys, file_grants, version_blobs, retired_blobs, live_video, live_of, edited_from, copied_blob, owner_index)
        values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
        (row.name, row.name, user, frappe.utils.now(), frappe.utils.now(), user, "vault:" + blob.name,
         sealed + "." + _b64(wrapped), json.dumps(grants) if grants else None, history, json.dumps(old), row.live_video, row.live_of, row.edited_from,
         frappe.db.get_value("File Blob", row.blob, "checksum") if row.copied_blob == row.blob else None, index))
    keys[row.name] = (blob.name, secret)


def _migrate(user, files, group, owner, apply):
    names = sorted(r.name for r in files)
    owners = {user: owner} if user else {name: _recipient(name) for name in {r.owner for r in files}}
    if any(not owners.get(r.owner) for r in files):
        return "missing_key"
    by_name = {r.name: r for r in files}
    for row in files:
        if not row.blob or not row.size:
            raise Deferred("missing_content")
        if row.live_video or row.live_of:
            peer = by_name.get(row.live_video or row.live_of)
            if (not peer or peer.owner != row.owner or peer.parent_node != row.parent_node
                    or (row.live_of and frappe.db.exists("Photo Hidden", {"file": row.name, "user": row.owner}))
                    or (row.live_video and (peer.live_of != row.name or not peer.mime.startswith("video/")))
                    or (row.live_of and (peer.live_video != row.name or not peer.mime.startswith("image/")))):
                raise Deferred("incomplete_pair")
        if row.mime not in SUPPORTED:
            raise Deferred("unsupported_format")
    for row in files:
        row.recipients = _recipients(row.name, row.owner)
        for principal, box in _recipients(row.parent_node, row.owner).items():
            with drive.as_user(principal):
                if drive.can(row.name):
                    row.recipients[principal] = box
    plans = _albums(user, group, set(names))
    if not apply:
        for row in files:
            _history(row)
        return "eligible"
    current = frappe.db.get_values(drive.NODE, {"name": ["in", names]}, ["name", "blob", "owner", "state", "title"],
                                   as_dict=True, for_update=True)
    if {(r.name, r.blob, r.owner, r.state, r.title) for r in current} != {
        (r.name, r.blob, r.owner, "Active", r.title) for r in files
    }:
        raise ValueError("Source changed")
    revisions = dict(frappe.db.get_values("Photo Metadata", {"file": ["in", names]}, ["file", "modified"], for_update=True))
    if any(revisions.get(row.name) != row.revision for row in files):
        raise ValueError("Metadata changed")
    memberships = frappe.db.get_values(ITEM, {"file": ["in", names]}, "album", pluck=True, for_update=True)
    if set(memberships) != group:
        raise ValueError("Album membership changed")
    keys = {}
    for account, recipient in owners.items():
        library = os.urandom(32)
        sealed = _b64(recipient.encrypt(library))
        with drive.as_user(account):
            for row in sorted(files, key=lambda r: bool(r.live_video)):
                if row.owner == account:
                    _replace(account, row, keys, library, sealed)
    for plan in plans:
        _convert_album(plan, keys)
    return "verified"


def _cleanup(apply, totals):
    from photos.api.photos import Metadata, Node

    rows = (vault._files(("Active", "Trashed")).join(Metadata).on(Metadata.file == Node.name)
            .where(Metadata.retired_blobs.notnull()).select(Node.name, Metadata.retired_blobs).run(as_dict=True))
    if not apply:
        totals["cleanup_pending"] += len(rows)
        return
    columns = gc.blob_reference_columns() if rows else []
    cutoff = frappe.utils.add_to_date(frappe.utils.now_datetime(), hours=-gc.MIN_AGE_HOURS)
    for row in rows:
        try:
            forget_blobs([row.name])
            remaining = []
            for name in set(filter(None, json.loads(row.retired_blobs))):
                blob = frappe.db.get_value("File Blob", name, ["name", "key", "driver", "is_private"], as_dict=True)
                if blob and not gc.delete_blob(blob, cutoff, frappe.logger("storage"), totals, columns=columns):
                    remaining.append(name)
            frappe.db.set_value("Photo Metadata", {"file": row.name}, "retired_blobs",
                                json.dumps(remaining) if remaining else None, update_modified=False)
            frappe.db.commit()
            totals["cleanup_pending" if remaining else "cleaned"] += 1
        except Exception:
            frappe.db.rollback()
            totals["cleanup_pending"] += 1
            frappe.logger("photos").exception("Could not complete media cleanup")


def _held():
    client = frappe.db.get_single_value("Photos Settings", "oauth_client")
    phones = set(frappe.get_all("OAuth Bearer Token", filters={"client": client, "status": "Active"}, pluck="user")) if client else set()
    recent = frappe.utils.add_days(frappe.utils.now_datetime(), -14)
    return {row.user for row in frappe.get_all("Photo Vault", fields=["user", "app_seen", "old_app_seen"])
            if (row.old_app_seen and row.old_app_seen > recent) or (row.user in phones and not row.app_seen)}


def run():
    with drive.as_user("Administrator"):
        totals = execute(apply=True, hold=_held())
    cleaned = Counter()
    for account in frappe.get_all(
        "Photo Vault", filters={"opened_converted": 1}, fields=["user", "has_password", "recovery_saved", "passkey"]
    ):
        if not vault.second_way(account):
            continue
        with drive.as_user(account.user):
            _cleanup(True, cleaned)
    return {**totals, "cleaned": cleaned["cleaned"], "cleanup_pending": totals["cleanup_pending"] - cleaned["cleaned"]}


def execute(user=None, apply=False, cleanup=False, hold=()):
    if not isinstance(apply, bool) or not isinstance(cleanup, bool) or frappe.session.user != "Administrator":
        raise frappe.PermissionError
    if apply and cleanup:
        frappe.throw("Convert first. Run cleanup separately after checking the converted photos.")
    owners = [user] if user else frappe.get_all("Drive Root", filters={"kind": "Personal", "state": "Active"}, pluck="user")
    totals = Counter(verified=0, eligible=0, missing_key=0, deferred=0, failed=0, cleaned=0, cleanup_pending=0)
    reasons = Counter()
    accounts = set(filter(None, owners)) - set(hold)
    rows = []
    for account in accounts:
        with drive.as_user(account):
            rows.extend(_sources(account))
    for files, group in _groups(rows):
        try:
            result = _migrate(user, files, group, _recipient(user) if user else None, apply)
            if apply:
                frappe.db.commit()
            else:
                frappe.db.rollback()
            totals[result] += len(files)
        except Deferred as reason:
            frappe.db.rollback()
            totals["deferred"] += len(files)
            reasons[str(reason)] += len(files)
        except Exception:
            frappe.db.rollback()
            totals["failed"] += len(files)
            frappe.logger("photos").exception("Could not convert library files")
    for account in accounts:
        with drive.as_user(account):
            _cleanup(cleanup, totals)
    return {**totals, "deferred_by_reason": dict(reasons)}
