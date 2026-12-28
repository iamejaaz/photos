import hashlib
import hmac
import json
from collections import Counter

import frappe
from frappe import _
from frappe.query_builder.functions import Coalesce
from frappe.rate_limiter import rate_limit
from frappe.utils import cint, formatdate, get_datetime, get_url, now_datetime
from frappe.utils.password import delete_all_passwords_for, get_decrypted_password
from pypika import Order

from photos import drive
from photos.api.photos import ACTIVE, GENERAL, MAX_PAGE_SIZE, PAGE_SIZE, Hidden, Metadata, media_base, media_query
from photos.api.preferences import my_person
from photos.smart.faces import available as faces_available
from photos.utils.permissions import can_access
from photos.utils.privacy import impersonating
from photos.utils import lock_user, names

ALBUM = "Photo Album"
Album = frappe.qb.DocType(ALBUM)
AlbumItem = frappe.qb.DocType("Photo Album Item")
Node = frappe.qb.DocType(drive.NODE)
Grant = frappe.qb.DocType(drive.GRANT)
Favourite = frappe.qb.DocType(drive.FAVOURITE)
PUBLIC = "$PUBLIC"
LINK = "$LINK:"
SHARING_SEEN = "photos_sharing_seen"
NODE_FIELDS = (
    Node.name,
    Node.title.as_("file_name"),
    Node.parent_node.as_("folder"),
    Node.size.as_("file_size"),
    Node.creation,
    Coalesce(Node.content_modified, Node.modified).as_("modified"),
    Node.owner,
)
NO_ACCESS = {"read": 0, "write": 0, "share": 0, "owner": 0, "download": 0, "upload": 0}
FULL_ACCESS = {"read": 1, "write": 1, "share": 1, "owner": 0, "download": 1, "upload": 1}


def album_node(album):
    return frappe.db.get_value(ALBUM, album, "node")


def album_access(album, user=None):
    from photos.api.album_keys import restrict

    user = user or frappe.session.user
    doc = frappe.db.get_value(
        ALBUM,
        album,
        ["owner", "node", "allow_uploads", "allow_download", "link_expires_on", "encrypted", "key_grants"],
        as_dict=True,
    )
    if not doc:
        return NO_ACCESS
    if user == doc.owner and user != "Guest":
        access = FULL_ACCESS | {"owner": 1}
        return restrict(album, doc, user, access) if doc.encrypted else access
    with drive.as_user(user):
        if not drive.can(doc.node, drive.READ):
            return NO_ACCESS
        result = {
            "read": 1,
            "upload": int(drive.can(doc.node, drive.UPLOAD)),
            "write": int(drive.can(doc.node, drive.EDIT)),
            "share": int(drive.can(doc.node, drive.MANAGE)),
        }
    result |= {"owner": 0, "download": 1}
    if doc.encrypted:
        return restrict(album, doc, user, result)
    if not _shared_directly(album, user):
        if link_closed(album, doc):
            return NO_ACCESS
        result["download"] = int(doc.allow_download)
        result["upload"] = int(result["upload"] or doc.allow_uploads)
    return result


def own_principals(user=None):
    user = user or frappe.session.user
    if user == "Guest":
        return []
    groups = frappe.get_all(
        "User Group Member", filters={"parenttype": "User Group", "user": user}, pluck="parent"
    )
    return [user, *(f"$GROUP:{group}" for group in groups), GENERAL]


def _shared_directly(album, user):
    return bool(_shares(own_principals(user), [album]))


def _is_link(principal):
    return principal == PUBLIC or principal.startswith(LINK)


def link_closed(album, doc):
    if doc.link_expires_on and now_datetime() > get_datetime(doc.link_expires_on):
        return True
    password = get_decrypted_password(ALBUM, album, "link_password", raise_exception=False)
    return (
        bool(password)
        and getattr(frappe.local, "request", None) is not None
        and not _unlocked(album, password)
    )


def _token(album, password):
    key = frappe.local.conf.get("encryption_key") or frappe.local.site
    return hmac.new(key.encode(), f"{album}:{password}".encode(), hashlib.sha256).hexdigest()[:40]


def _unlocked(album, password):
    cookie = frappe.request.cookies.get(f"photos_album_{album}") or ""
    return hmac.compare_digest(cookie, _token(album, password))


def _has_public_link(album):
    return any(_is_link(row.principal) for row in _shares(None, [album]))


@frappe.whitelist(allow_guest=True)
def album_gate(album: str):
    _check_lookups(album)
    doc = frappe.db.get_value(ALBUM, album, ["title", "owner", "link_expires_on", "encrypted"], as_dict=True)
    if not doc:
        _count_failed_lookup()
        return {"missing": True, "expired": False, "locked": False}
    if not _has_public_link(album):
        _count_failed_lookup()
        frappe.throw("This album isn't shared with you.", frappe.PermissionError)
    expired = bool(doc.link_expires_on and now_datetime() > get_datetime(doc.link_expires_on))
    password = get_decrypted_password(ALBUM, album, "link_password", raise_exception=False)
    locked = not expired and bool(password) and not _unlocked(album, password)
    gate = {"expired": expired, "locked": locked}
    if locked:
        gate |= {
            "title": "" if doc.encrypted else doc.title,
            "owner_name": frappe.db.get_value("User", doc.owner, "full_name"),
        }
    return gate


@frappe.whitelist(allow_guest=True, methods=["POST"])
@rate_limit(limit=10, seconds=10 * 60)
def unlock_album(album: str, password: str):
    failed = frappe.cache.make_key(f"photos-unlock-failed:{album}")
    mine = frappe.cache.make_key(f"photos-unlock-failed:{album}:{frappe.local.request_ip}")
    count = frappe.utils.cint(frappe.safe_decode(frappe.cache.get(failed)))
    if count >= UNLOCK_FAILURES * 5 or (count >= UNLOCK_FAILURES and frappe.cache.get(mine)):
        frappe.throw("Too many wrong passwords. Try again in a few minutes.", frappe.RateLimitExceededError)
    saved = get_decrypted_password(ALBUM, album, "link_password", raise_exception=False)
    if not saved or not _has_public_link(album) or not hmac.compare_digest(saved, password or ""):
        for key in (failed, mine):
            if frappe.cache.incr(key) == 1:
                frappe.cache.expire(key, 10 * 60)
        frappe.throw("That password is not right.", frappe.AuthenticationError)
    frappe.local.cookie_manager.set_cookie(
        f"photos_album_{album}", _token(album, saved), max_age=30 * 24 * 60 * 60, httponly=True
    )


@frappe.whitelist()
def get_link_settings(album: str):
    _require(album, "owner")
    doc = frappe.db.get_value(
        ALBUM, album, ["allow_uploads", "allow_download", "link_expires_on"], as_dict=True
    )
    doc.has_password = bool(get_decrypted_password(ALBUM, album, "link_password", raise_exception=False))
    doc.public = _has_public_link(album)
    return doc


@frappe.whitelist(methods=["POST"])
def save_link_settings(
    album: str,
    allow_uploads: bool = False,
    allow_download: bool = True,
    link_expires_on: str | None = None,
    password: str | None = None,
    remove_password: bool = False,
):
    _require(album, "owner")
    doc = frappe.get_doc(ALBUM, album)
    doc.allow_uploads = int(bool(allow_uploads) and not doc.encrypted)
    doc.allow_download = int(bool(allow_download))
    expires = get_datetime(link_expires_on) if link_expires_on else None
    if expires and expires != doc.link_expires_on and expires < now_datetime():
        frappe.throw(_("Pick a date that has not passed."))
    doc.link_expires_on = expires
    if remove_password:
        doc.link_password = None
    elif password:
        doc.link_password = password
    doc.save(ignore_permissions=True)
    if remove_password:
        delete_all_passwords_for(ALBUM, album)
    return get_link_settings(album)


def can_read(file, album=None):
    if can_access(file, "read"):
        owner = frappe.db.get_value(drive.NODE, file, "owner")
        return owner == frappe.session.user or not hidden_by_owner(file)
    if not album or not album_access(album)["read"]:
        return False
    member = frappe.db.get_value("Photo Metadata", file, "live_of") or file
    if member != file and not frappe.db.exists(
        drive.NODE, {"name": file, "state": ACTIVE, "kind": "file", "mime": ["like", "video/%"]}
    ):
        return False
    return not frappe.db.get_value(ALBUM, album, "encrypted") and bool(
        _album_members(album).where(Node.name == member).limit(1).run()
    )


def can_take(file, album=None):
    return can_access(file, "read") or bool(album and album_access(album)["download"])


def _visible_to_album():
    return Node.name.notin(frappe.qb.from_(Hidden).select(Hidden.file).where(Hidden.user == Node.owner))


def _album_members(album):
    # Drive can replace a file without changing its node ID. Recheck the
    # current media type and visibility for direct reads as well as listings.
    return (
        media_base(check_permission=False, archived=None, hidden=None)
        .join(AlbumItem)
        .on((AlbumItem.file == Node.name) & (AlbumItem.album == album))
        .select(AlbumItem.file)
        .where(AlbumItem.wrapped_blob.isnull())
        .where(_visible_to_album())
    )


def visible_files(album, order=Order.asc):
    return _album_members(album).orderby(AlbumItem.creation, order=order).run(pluck=True)


def hidden_by_owner(file):
    owner = frappe.db.get_value(drive.NODE, file, "owner")
    return bool(frappe.db.exists("Photo Hidden", {"user": owner, "file": file}))


def link_only(album, user=None):
    user = user or frappe.session.user
    if user == "Guest":
        return True
    if user == frappe.db.get_value(ALBUM, album, "owner"):
        return False
    return not _shared_directly(album, user)


PRIVATE_FIELDS = ("owner", "folder", "added_by", "latitude", "longitude", "place")
OTHERS_FIELDS = ("owner", "folder", "latitude", "longitude", "place")


def _require(album, ptype):
    _check_lookups(album)
    access = album_access(album)
    if not access["read"] and not _has_public_link(album):
        _count_failed_lookup()
    if not access[ptype]:
        frappe.throw("You don't have access to this album.", frappe.PermissionError)
    return access


def _lookups_key():
    return frappe.cache.make_key(f"photos-album-lookups:{frappe.local.request_ip}")


def too_many_lookups():
    return cint(frappe.safe_decode(frappe.cache.get(_lookups_key()))) >= FAILED_LOOKUPS


def _too_many_lookups(album):
    return too_many_lookups() and link_only(album)


def _check_lookups(album):
    if _too_many_lookups(album):
        frappe.throw(_("Too many attempts. Try again in a few minutes."), frappe.RateLimitExceededError)


def _count_failed_lookup():
    key = _lookups_key()
    if frappe.cache.incr(key) == 1:
        frappe.cache.expire(key, 10 * 60)


def _shares(principals, albums=None):
    query = (
        frappe.qb.from_(Grant)
        .join(Album)
        .on(Album.node == Grant.node)
        .select(Album.name.as_("album"), Grant.principal, Grant.creation)
        .where(Grant.role >= drive.READ)
        .where(Grant.expires_on.isnull() | (Grant.expires_on > now_datetime()))
        .orderby(Grant.creation)
    )
    if principals is not None:
        query = query.where(Grant.principal.isin(principals or [None]))
    if albums is not None:
        query = query.where(Album.name.isin(albums or [None]))
    return query.run(as_dict=True)


def _readable(albums, user):
    nodes = dict(
        frappe.get_all(
            ALBUM, filters={"name": ["in", list(albums) or [""]]}, fields=["name", "node"], as_list=True
        )
    )
    with drive.as_user(user):
        return [album for album in albums if drive.can(nodes.get(album), drive.READ)]


def readable_albums(user=None):
    user = user or frappe.session.user
    own = frappe.get_all(ALBUM, filters={"owner": user}, pluck="name") if user != "Guest" else []
    shared = {row.album for row in _shares(own_principals(user))} - set(own)
    return list({*own, *_readable(shared, user)})


def album_has_permission(doc, ptype=None, user=None):
    if impersonating():
        return False
    if ptype == "create" or doc.is_new():
        return True
    access = album_access(doc.name, user)
    return bool(access["read"] if ptype in (None, "read", "select", "print") else access["owner"])


def album_row_has_permission(doc, ptype=None, user=None):
    if impersonating() or ptype not in (None, "read", "select", "print"):
        return False
    return bool(album_access(doc.album, user)["read"])


def album_rows_condition(user=None, doctype=None):
    if impersonating():
        return "1 = 0"
    names = ", ".join(frappe.db.escape(name) for name in readable_albums(user)) or "''"
    field = "name" if doctype == ALBUM else "album"
    return f"`tab{doctype}`.`{field}` in ({names})"


def _summaries(names):
    from photos.api.album_keys import holders, members, packet_for

    rows = frappe.get_all(
        ALBUM,
        filters={"name": ["in", names or [""]]},
        fields=["name", "title", "cover", "node", "owner", "creation", "modified", "is_link", "auto_people", "encrypted", "key_title", "key_epoch", "key_grants", "key_proofs"],
        order_by="modified desc",
    )
    owners = {row.name: row.owner for row in rows}
    shares = _shares(None, names)
    direct = {(row.album, row.principal) for row in shares}
    public = {row.album for row in shares if _is_link(row.principal)}
    site = {row.album for row in shares if row.principal == GENERAL}
    people = Counter(
        row.album
        for row in shares
        if row.principal.startswith("$GROUP:")
        or (not row.principal.startswith("$") and row.principal != owners.get(row.album))
    )
    span = {
        album: (earliest, latest)
        for album, earliest, latest in frappe.db.sql(
            """
            select item.album,
                min(coalesce(meta.taken_on, node.content_modified, node.creation)),
                max(coalesce(meta.taken_on, node.content_modified, node.creation))
            from `tabPhoto Album Item` item
            join `tabDrive Node` node on node.name = item.file
            left join `tabPhoto Metadata` meta on meta.file = item.file
            where item.album in %(names)s
                and node.state = %(active)s
                and not exists (
                    select 1 from `tabPhoto Hidden` hidden where hidden.file = node.name and hidden.user = node.owner
                )
            group by item.album
            """,
            {"names": names or [""], "active": ACTIVE},
        )
    }
    for row in rows:
        items = (
            members(row.name)
            .select(Node.name, Node.title, AlbumItem.wrapped_key)
            .orderby(AlbumItem.creation, order=Order.desc)
            .run()
            if row.encrypted else visible_files(row.name, Order.desc)
        )
        row.count = len(items)
        row.earliest, row.latest = span.get(row.name, (None, None))
        grants = json.loads(row.pop("key_grants") or "{}")
        grants = {key: value for key, value in grants.items() if (row.name, key) in direct}
        proofs = json.loads(row.pop("key_proofs") or "{}")
        if row.encrypted:
            row.key_packet = packet_for(grants, frappe.session.user)
            row.needs_proof = row.owner == frappe.session.user and bool(holders(grants) - set(proofs))
            chosen = next((item for item in items if item[0] == row.cover), items[0]) if items else (None, None, None)
            row.cover, row.cover_title, row.cover_key = chosen
        elif not row.cover or row.cover not in items:
            row.cover = items[0] if items else None
        row.owner_name = frappe.db.get_value("User", row.owner, "full_name")
        row.general = "public" if row.name in public else "site" if row.name in site else None
        row.people = people[row.name]
        row.shared = bool(row.general or row.people)
        row.auto_people = json.loads(row.auto_people or "[]")
        row.auto_people_names = [
            frappe.db.get_value("Photo Person", person, "person_name") or _("Unnamed")
            for person in row.auto_people
        ]
    return rows


@frappe.whitelist()
def albums():
    return _summaries(
        frappe.get_all(ALBUM, filters={"owner": frappe.session.user, "is_link": 0}, pluck="name")
    )


@frappe.whitelist(methods=["POST"])
def set_auto_people(album: str, people: list[str] | str):
    from photos.utils import auto_albums

    _require(album, "owner")
    _plain_album(album)
    people = names(people) or []
    owner = frappe.db.get_value(ALBUM, album, "owner")
    lock_user(owner)
    own = set(
        frappe.db.get_values(
            "Photo Person",
            {"owner": owner, "name": ["in", people or [""]]},
            order_by="name",
            pluck=True,
            for_update=True,
        )
    )
    people = [person for person in people if person in own]
    frappe.db.set_value(ALBUM, album, "auto_people", json.dumps(people) if people else None)
    return auto_albums.backfill(album, people)


@frappe.whitelist()
def share_links():
    return _summaries(
        frappe.get_all(ALBUM, filters={"owner": frappe.session.user, "is_link": 1}, pluck="name")
    )


@frappe.whitelist(methods=["POST"])
def create_share_link(files: list[str] | str):
    files = names(files)
    if not files:
        frappe.throw("Pick at least one photo.")
    for file in files:
        if not can_access(file, "share"):
            frappe.throw("You can't share one of these photos.", frappe.PermissionError)
    files = list(dict.fromkeys(files))
    if existing := _open_link(files):
        return existing
    album = frappe.get_doc({"doctype": ALBUM, "title": _link_title(files), "is_link": 1}).insert(
        ignore_permissions=True
    )
    add_to_album(album.name, files)
    drive.grant(album.node, PUBLIC, drive.READ)
    return album.name


def _open_link(files):
    links = frappe.get_all(
        ALBUM,
        filters={"owner": frappe.session.user, "is_link": 1, "encrypted": 0},
        fields=["name", "link_expires_on"],
        order_by="creation desc",
    )
    for link in links:
        if link.link_expires_on and now_datetime() > get_datetime(link.link_expires_on):
            continue
        items = frappe.get_all("Photo Album Item", filters={"album": link.name}, pluck="file")
        if set(items) == set(files) and _has_public_link(link.name):
            return link.name


def _link_title(files):
    first, last = frappe.db.sql(
        """
        select min(coalesce(meta.taken_on, node.content_modified, node.creation)),
            max(coalesce(meta.taken_on, node.content_modified, node.creation))
        from `tabDrive Node` node
        left join `tabPhoto Metadata` meta on meta.file = node.name
        where node.name in %(files)s
        """,
        {"files": files},
    )[0]
    start, end = (formatdate(value, "d MMM yyyy") for value in (first, last))
    when = start if start == end else _("{0} to {1}").format(start, end)
    if len(files) == 1:
        return _("Photo from {0}").format(when)
    return _("{0} photos from {1}").format(len(files), when)


@frappe.whitelist()
def shared_albums():
    user = frappe.session.user
    joined = frappe.db.get_value("User", user, "creation")
    shared_on, direct = {}, set()
    for row in _shares(own_principals(user)):
        shared_on.setdefault(row.album, None)
        if not shared_on[row.album] and row.creation > joined:
            shared_on[row.album] = row.creation
        if row.principal != GENERAL:
            direct.add(row.album)
    rows = [row for row in _summaries(list(shared_on)) if row.owner != user and not row.is_link]
    seen = frappe.defaults.get_user_default(SHARING_SEEN, user)
    for row in rows:
        row.access = album_access(row.name, user)
        row.shared_on = shared_on.get(row.name)
        row.direct = row.name in direct
        row.unseen = bool(row.direct and row.shared_on and (not seen or row.shared_on > get_datetime(seen)))
    return [row for row in rows if row.access["read"]]


@frappe.whitelist(methods=["POST"])
def mark_sharing_seen():
    frappe.defaults.set_user_default(SHARING_SEEN, str(now_datetime()))


def link_preview(path):
    from photos.api.album_keys import members

    parts = (path or "").strip("/").split("/")
    if len(parts) != 3 or parts[:2] != ["photos", "albums"]:
        return None
    album = parts[2]
    if _too_many_lookups(album):
        return None
    doc = frappe.db.get_value(ALBUM, album, ["title", "cover", "owner", "link_expires_on", "encrypted"], as_dict=True)
    if not doc or not _has_public_link(album):
        if not doc or not album_access(album)["read"]:
            _count_failed_lookup()
        return None
    if doc.link_expires_on and now_datetime() > get_datetime(doc.link_expires_on):
        return None
    if get_decrypted_password(ALBUM, album, "link_password", raise_exception=False):
        return None
    if doc.encrypted:
        items, cover = members(album).select(Node.name).run(pluck=True), None
    else:
        items = visible_files(album, Order.desc)
        cover = doc.cover if doc.cover in items else (items[0] if items else None)
    count = _("1 item") if len(items) == 1 else _("{0} items").format(len(items))
    owner = frappe.db.get_value("User", doc.owner, "full_name")
    title = _("Photo album") if doc.encrypted else doc.title
    preview = {"title": title, "description": _("{0} shared by {1}").format(count, owner)}
    if cover:
        preview["image"] = get_url(
            f"/api/method/photos.api.media.thumbnail?entity_name={cover}&album={album}&large=1"
        )
    return preview


def _allow_plaintext_upload(owner):
    users = {owner, frappe.session.user} - {"Guest"}
    return bool(owner) and not frappe.db.exists("Photo Vault", {"user": ["in", list(users)]})


def _plain_album(album):
    if frappe.db.get_value(ALBUM, album, "encrypted"):
        raise frappe.PermissionError


def _require_plaintext_upload(album):
    _plain_album(album)
    owner = frappe.db.get_value(ALBUM, album, "owner")
    if not _allow_plaintext_upload(owner):
        frappe.throw("Unencrypted uploads are unavailable for this album.", frappe.PermissionError)
    return owner


@frappe.whitelist(allow_guest=True, methods=["POST"])
def album_upload_access(album: str, operation: str):
    permission = {"collect": "upload", "selfie": "read", "write": "write"}.get(operation)
    if not permission:
        frappe.throw("Invalid album operation.", frappe.PermissionError)
    _require(album, permission)
    _require_plaintext_upload(album)
    return {"user": frappe.session.user, "album": album, "operation": operation}


@frappe.whitelist(allow_guest=True)
def get_album(album: str):
    access = _require(album, "read")
    summary = _summaries([album])[0]
    summary.access = access
    if summary.encrypted and access["owner"]:
        summary.people_rule = frappe.db.get_value(ALBUM, album, "people_rule")
    summary.allow_plaintext_upload = _allow_plaintext_upload(summary.owner)
    summary.find_me = int(not summary.encrypted and faces_available() and _has_faces(album))
    summary.me = int(bool(summary.find_me and my_person()))
    if link_only(album):
        summary.owner = None
        summary.update(auto_people=[], auto_people_names=[])
    return summary


def _has_faces(album):
    return bool(
        frappe.db.exists("Photo Face", {"file": ["in", visible_files(album) or [""]], "not_a_face": 0})
    )


@frappe.whitelist(allow_guest=True)
def album_files(album: str):
    from photos.api.album_keys import members

    _require(album, "read")
    doc = frappe.db.get_value(ALBUM, album, ["encrypted", "owner"], as_dict=True)
    if doc.encrypted:
        return members(album).select(Node.name).orderby(AlbumItem.creation).run(pluck=True)
    return visible_files(album)


@frappe.whitelist(allow_guest=True)
def album_photos(album: str, start: int = 0, limit: int | None = None, only: list[str] | str | None = None):
    access = _require(album, "read")
    from photos.api.album_keys import members

    doc = frappe.db.get_value(ALBUM, album, ["encrypted", "owner"], as_dict=True)
    can_download = access["download"]
    private = link_only(album)
    start = max(cint(start), 0)
    limit = min(max(cint(limit), 0) or PAGE_SIZE, MAX_PAGE_SIZE)
    user = frappe.session.user
    if doc.encrypted:
        query = members(album).left_join(Metadata).on(Metadata.file == Node.name).select(AlbumItem.wrapped_key.as_("album_key"), Metadata.live_video).orderby(Node.content_modified, order=Order.desc)
    else:
        query = (
            media_query(check_permission=False, archived=None)
            .join(AlbumItem)
            .on((AlbumItem.file == Node.name) & (AlbumItem.album == album))
            .where(_visible_to_album())
        )
    query = (
        query.select(*NODE_FIELDS)
        .select(AlbumItem.owner.as_("added_by"), AlbumItem.added_by_name)
        .left_join(Favourite)
        .on((Favourite.node == Node.name) & (Favourite.user == user))
        .select(Favourite.name.as_("is_favourite"))
        .orderby(Node.name, order=Order.asc)
        .limit(limit + 1)
        .offset(start)
    )
    if only is not None:
        only = json.loads(only) if isinstance(only, str) else only
        query = query.where(Node.name.isin(only or [""]))
    rows = query.run(as_dict=True)
    likes = frappe.get_all(
        "Photo Album Activity",
        filters={"album": album, "type": "Like", "file": ["in", [row["name"] for row in rows] or [""]]},
        fields=["file", "owner"],
    )
    liked_by = {}
    for like in likes:
        liked_by.setdefault(like.file, []).append(like.owner)
    for row in rows:
        row["mine"] = int(user != "Guest" and row["added_by"] == user)
        row["added_by"] = frappe.utils.get_fullname(row["added_by"])
        row["likes"] = len(liked_by.get(row["name"], []))
        row["liked"] = user in liked_by.get(row["name"], [])
        row["file_url"] = None
        row["album"] = album
        if doc.encrypted:
            row["encrypted"] = 1
        row["read"] = 1
        row["write"] = int(user != "Guest" and row["owner"] == user)
        row["download"] = can_download
        if private:
            row.update(dict.fromkeys(PRIVATE_FIELDS))
        elif row["owner"] != user:
            row.update(dict.fromkeys(OTHERS_FIELDS))
    from photos.api.vault import attach_edits

    attach_edits(rows)
    return {"rows": rows[:limit], "has_next": len(rows) > limit, "next_start": start + min(len(rows), limit)}


UNLOCK_FAILURES = 60
FAILED_LOOKUPS = 500
SELFIE_MAX_SIZE = 15 * 1024 * 1024
SELFIE_MAX_PIXELS = 50_000_000


@frappe.whitelist(allow_guest=True, methods=["POST"])
@rate_limit(limit=20, seconds=10 * 60)
@rate_limit(key="album", ip_based=False, limit=100, seconds=10 * 60)
def find_me(album: str):
    from io import BytesIO

    from PIL import Image

    from photos.smart import faces
    from photos.utils.formats import upright

    if not album_access(album)["read"]:
        frappe.throw("You don't have access to this album.", frappe.PermissionError)
    if not faces.available():
        frappe.throw("Finding people is not turned on for this site.")
    upload = frappe.request.files.get("selfie")
    if not upload and (person := my_person()):
        return sorted(faces.find_known(person, visible_files(album)))
    if not upload:
        frappe.throw("Take a selfie first.")
    _require_plaintext_upload(album)
    content = upload.stream.read(SELFIE_MAX_SIZE + 1)
    if len(content) > SELFIE_MAX_SIZE:
        frappe.throw("That photo is too large.")
    try:
        with Image.open(BytesIO(content)) as image:
            if image.width * image.height > SELFIE_MAX_PIXELS:
                raise ValueError
            selfie = upright(image).convert("RGB")
    except Exception:
        frappe.throw("That photo could not be read. Try again.")
    found = faces.find_person(selfie, visible_files(album))
    if found is None:
        frappe.throw("No face found. Try again with your face clearly in view.")
    return sorted(found)


@frappe.whitelist(methods=["POST"])
def create_album(title: str, files: list[str] | str | None = None):
    album = frappe.get_doc({"doctype": ALBUM, "title": title.strip()}).insert(ignore_permissions=True)
    if files:
        add_to_album(album.name, files)
    return album.name


@frappe.whitelist(methods=["POST"])
def rename_album(album: str, title: str):
    _require(album, "write")
    doc = frappe.get_doc(ALBUM, album)
    if doc.encrypted:
        raise frappe.PermissionError
    doc.title = title.strip()
    doc.save(ignore_permissions=True)


@frappe.whitelist(methods=["POST"])
def set_cover(album: str, file: str):
    _require(album, "write")
    if not frappe.db.exists("Photo Album Item", {"album": album, "file": file}):
        frappe.throw("That photo is not in this album.")
    frappe.db.set_value(ALBUM, album, "cover", file)


@frappe.whitelist(methods=["POST"])
def delete_album(album: str, trash_photos: bool = False):
    _require(album, "owner")
    if frappe.parse_json(trash_photos) if isinstance(trash_photos, str) else trash_photos:
        files = frappe.get_all("Photo Album Item", filters={"album": album}, pluck="file")
        mine = frappe.get_all(
            drive.NODE,
            filters={"name": ["in", files or [""]], "owner": frappe.session.user, "state": "Active"},
            pluck="name",
        )
        drive.trash(mine)
    frappe.db.delete("Photo Album Item", {"album": album})
    frappe.db.delete("Photo Album Activity", {"album": album})
    frappe.delete_doc(ALBUM, album, ignore_permissions=True)


@frappe.whitelist(methods=["POST"])
def leave_album(album: str):
    user = frappe.session.user
    node = album_node(album)
    grant = {"node": node, "principal": user, "role": [">=", drive.READ]}
    if user == "Guest" or not node or not frappe.db.exists(drive.GRANT, grant):
        return
    with drive.as_user("Administrator"):
        drive.revoke(node, user)


@frappe.whitelist()
def album_candidates(start: int = 0, limit: int | None = None, encrypted: int = 0):
    from photos.api import vault
    from photos.api.photos import page, timeline

    if encrypted:
        return page(media_query(encrypted=True, shared=False).where(vault.encrypted_condition(Node)), start, limit)

    return timeline(start=start, limit=limit)


@frappe.whitelist(methods=["POST"])
def add_to_album(album: str, files: list[str] | str):
    _require(album, "write")
    _plain_album(album)
    files = names(files)
    if files:
        # Apply the same visibility rules as album_photos before inserting any item.
        eligible = (
            media_base(check_permission=False, archived=None)
            .select(Node.name)
            .where(Node.name.isin(files))
            .where(_visible_to_album())
            .run(pluck=True)
        )
        if set(eligible) != set(files):
            frappe.throw("Only visible, unencrypted photos and videos can be added.", frappe.PermissionError)
    existing = set(frappe.get_all("Photo Album Item", filters={"album": album}, pluck="file"))
    added = 0
    for file in files:
        if file in existing or not can_access(file, "share"):
            continue
        existing.add(file)
        try:
            frappe.get_doc({"doctype": "Photo Album Item", "album": album, "file": file}).insert(
                ignore_permissions=True
            )
            added += 1
        except frappe.UniqueValidationError:
            pass
    frappe.db.set_value(ALBUM, album, "modified", frappe.utils.now_datetime())
    return added


@frappe.whitelist(methods=["POST"])
def remove_from_album(album: str, files: list[str] | str):
    files = names(files)
    if not album_access(album)["write"]:
        _require(album, "read")
        user = frappe.session.user
        own = frappe.get_all("Photo Album Item", filters={"album": album, "file": ["in", files], "owner": user}, pluck="file")
        if user == "Guest" or set(own) != set(files):
            frappe.throw("You can only remove photos you added.", frappe.PermissionError)
    frappe.db.delete("Photo Album Item", {"album": album, "file": ["in", files]})
    frappe.db.delete("Photo Album Activity", {"album": album, "file": ["in", files]})


@frappe.whitelist(allow_guest=True)
def activity(album: str):
    _require(album, "read")
    rows = frappe.get_all(
        "Photo Album Activity",
        filters={"album": album},
        fields=["name", "type", "file", "content", "owner", "creation"],
        order_by="creation asc",
    )
    users = {
        user.name: user
        for user in frappe.get_all(
            "User",
            filters={"name": ["in", list({row.owner for row in rows}) or [""]]},
            fields=["name", "full_name", "user_image"],
        )
    }
    for row in rows:
        user = users.get(row.owner) or {}
        row.full_name = user.get("full_name") or row.owner
        row.user_image = user.get("user_image")
    if link_only(album):
        for row in rows:
            row.owner = None
    return rows


@frappe.whitelist(methods=["POST"])
def add_comment(album: str, content: str, file: str | None = None):
    _require(album, "read")
    content = (content or "").strip()
    if not content:
        frappe.throw("Write something first.")
    _check_file(album, file)
    doc = frappe.get_doc(
        {
            "doctype": "Photo Album Activity",
            "album": album,
            "file": file,
            "type": "Comment",
            "content": content,
        }
    ).insert(ignore_permissions=True)
    _broadcast(album)
    return doc.name


@frappe.whitelist(methods=["POST"])
def toggle_like(album: str, file: str | None = None):
    _require(album, "read")
    _check_file(album, file)
    frappe.db.get_value(ALBUM, album, "name", for_update=True)
    filters = {
        "album": album,
        "file": file or ["is", "not set"],
        "type": "Like",
        "owner": frappe.session.user,
    }
    existing = frappe.db.get_value("Photo Album Activity", filters, for_update=True)
    if existing:
        frappe.db.delete("Photo Album Activity", filters)
    else:
        frappe.get_doc(
            {"doctype": "Photo Album Activity", "album": album, "file": file, "type": "Like"}
        ).insert(ignore_permissions=True)
    _broadcast(album)
    return not existing


@frappe.whitelist(methods=["POST"])
def delete_activity(name: str):
    row = frappe.db.get_value("Photo Album Activity", name, ["album", "owner"], as_dict=True)
    if not row:
        return
    if row.owner != frappe.session.user and not album_access(row.album)["owner"]:
        frappe.throw("Only the author or the album owner can remove this.", frappe.PermissionError)
    frappe.delete_doc("Photo Album Activity", name, ignore_permissions=True)
    _broadcast(row.album)


def _check_file(album, file):
    if file and not frappe.db.exists("Photo Album Item", {"album": album, "file": file}):
        frappe.throw("That photo is not in this album.")


def _broadcast(album):
    owner = frappe.db.get_value(ALBUM, album, "owner")
    members = [row.principal for row in _shares(None, [album]) if "@" in row.principal]
    for user in {owner, *members}:
        frappe.publish_realtime("photos-album-activity", {"album": album}, user=user, after_commit=True)
