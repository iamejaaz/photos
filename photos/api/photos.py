import json
import re
import shutil
import tempfile
from pathlib import Path

import frappe
from frappe.utils import cint
from pypika import Criterion, CustomFunction, Order
from pypika import functions as fn

from photos import drive
from photos.smart import clip
from photos.utils.metadata import HASH_SIZE, enqueue_missing, file_hash
from photos.utils.permissions import can_access, photo_access
from photos.utils import lock_user, names, saved_default

Node = frappe.qb.DocType(drive.NODE)
Container = frappe.qb.DocType(drive.NODE).as_("container")
Clip = frappe.qb.DocType(drive.NODE).as_("clip")
Favourite = frappe.qb.DocType(drive.FAVOURITE)
Grant = frappe.qb.DocType(drive.GRANT)
User = frappe.qb.DocType("User")
Metadata = frappe.qb.DocType("Photo Metadata")
Archive = frappe.qb.DocType("Photo Archive")
Hidden = frappe.qb.DocType("Photo Hidden")
Face = frappe.qb.DocType("Photo Face")
Year = CustomFunction("YEAR", ["date"])
Month = CustomFunction("MONTH", ["date"])
DayOfMonth = CustomFunction("DAYOFMONTH", ["date"])

GENERAL = "$GENERAL"
ACTIVE = "Active"
TRASHED = "Trashed"
PAGE_SIZE = 120
MAX_PAGE_SIZE = 5000
MONTHS = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
]
STOP_WORDS = set("a an and at by for from in my near of on or our some the to with".split())

taken = fn.Coalesce(Metadata.taken_on, Node.content_modified, Node.creation)


def media_query(order=None, **kwargs):
    return (
        media_base(**kwargs)
        .select(
            taken.as_("taken"),
            Node.mime.as_("mime_type"),
            Metadata.name.as_("metadata"),
            Metadata.width,
            Metadata.height,
            Metadata.duration,
            Metadata.camera,
            Metadata.latitude,
            Metadata.longitude,
            Metadata.place,
            Metadata.live_video,
            Metadata.motion_photo,
            Metadata.edited_from,
        )
        .orderby(order or taken, order=Order.desc)
    )


def media_base(
    state=ACTIVE, check_permission=True, shared=True, archived=False, hidden=False, libraries=False, encrypted=False, companions=False
):
    query = (
        frappe.qb.from_(Node)
        .join(Container)
        .on(Container.name == Node.parent_node)
        .left_join(Metadata)
        .on(Metadata.file == Node.name)
        .where(Node.state == state)
        .where(Node.kind == "file")
        .where(Node.is_template == 0)
        .where(Container.kind != "document")
        .where(_is_media(encrypted, shared=shared and check_permission))
    )
    if not companions:
        query = query.where(Metadata.live_of.isnull())
    if check_permission:
        query = query.where(_scope(shared, libraries))
        if shared:
            hidden_by_owner = frappe.qb.from_(Hidden).select(Hidden.file).where(Hidden.user == Node.owner)
            query = query.where((Node.owner == frappe.session.user) | Node.name.notin(hidden_by_owner))
    archived_files = frappe.qb.from_(Archive).select(Archive.file).where(Archive.user == frappe.session.user)
    if archived is not None:
        query = query.where(Node.name.isin(archived_files) if archived else Node.name.notin(archived_files))
    hidden_files = frappe.qb.from_(Hidden).select(Hidden.file).where(Hidden.user == frappe.session.user)
    if hidden is not None:
        query = query.where(Node.name.isin(hidden_files) if hidden else Node.name.notin(hidden_files))
    return query


def _is_media(encrypted=False, *, shared=False):
    media = Criterion.any([Node.mime.like(pattern) for pattern in drive.MEDIA_MIMES])
    if not encrypted:
        return media
    from photos.api.vault import encrypted_condition

    return media | encrypted_condition(Node, shared=shared)


def _scope(shared=True, libraries=False):
    criterion = Node.root == (drive.personal_root(create=False) or "")
    if not shared:
        return criterion
    user = frappe.session.user
    rows = _shared_grants()
    roots = list({row.name if row.kind == "root" else row.root for row in rows})
    if roots:
        rows += _shared_grants(site_roots=roots)
    granted, denied = [], []
    shown = None if libraries else timeline_libraries()
    for row in rows:
        if row.role >= drive.READ and shown is not None and _is_library(row) and row.name not in shown:
            continue
        if row.kind == "file":
            row.term = Node.name == row.name
        elif row.kind == "root":
            row.term = Node.root == row.name
        else:
            row.term = (Node.root == row.root) & Node.path.like(f"{row.path or '/'}{row.name}/%")
        row.chain = [row.root, *filter(None, (row.path or "").split("/")), row.name]
        if row.kind == "root":
            row.chain = [row.name]
        row.tier = 0 if row.principal == user else 1 if row.principal != GENERAL else 2
        (granted if row.role >= drive.READ else denied).append(row)
    named = [row for row in granted if row.tier < 2]
    terms = []
    for row in granted:
        if row.tier == 2 and not any(_inside(row, other) for other in named):
            continue
        blocked = [
            other.term
            for other in denied
            if _inside(other, row) and (len(other.chain) > len(row.chain) or other.tier <= row.tier)
        ]
        terms.append(row.term & ~Criterion.any(blocked) if blocked else row.term)
    if terms:
        criterion = criterion | Criterion.any(terms)
    return criterion


def _inside(row, other):
    return row.chain[: len(other.chain)] == other.chain


def _is_library(row):
    return row.kind == "folder" and row.title == drive.LIBRARY_FOLDER and row.parent_node == row.root


def timeline_libraries():
    from photos.api.preferences import get_preferences

    return set(get_preferences()["timeline_libraries"])


def _shared_grants(site_roots=None):
    user = frappe.session.user
    if user == "Guest":
        return []
    principals = [GENERAL] if site_roots else [user] + [
        f"$GROUP:{group}"
        for group in frappe.get_all("User Group Member", filters={"user": user}, pluck="parent")
    ]
    root = drive.personal_root(user, create=False) or ""
    query = (
        frappe.qb.from_(Grant)
        .join(Node)
        .on(Node.name == Grant.node)
        .select(
            Node.name,
            Node.kind,
            Node.root,
            Node.path,
            Node.title,
            Node.parent_node,
            Node.owner,
            Grant.role,
            Grant.principal,
            Grant.creation.as_("shared_on"),
        )
        .where(Grant.principal.isin(principals))
        .where(Grant.expires_on.isnull() | (Grant.expires_on > frappe.utils.now_datetime()))
        .where(Node.state == ACTIVE)
        .where(Node.kind.isin(["file", "folder", "root"]))
        .where(Node.name != root)
        .where(Node.root.isnull() | (Node.root != root))
    )
    if site_roots:
        query = query.where(Node.root.isin(site_roots) | Node.name.isin(site_roots))
    return query.limit(5000).run(as_dict=True)


def _relative_dates():
    from frappe.utils import add_days, add_months, get_first_day, get_first_day_of_week, get_last_day, getdate

    today = getdate()
    week = get_first_day_of_week(today)
    last_month = add_months(today, -1)
    new_year = today.replace(month=1, day=1)
    return {
        "today": (today, today),
        "yesterday": (add_days(today, -1), add_days(today, -1)),
        "this week": (week, today),
        "last week": (add_days(week, -7), add_days(week, -1)),
        "this month": (get_first_day(today), today),
        "last month": (get_first_day(last_month), get_last_day(last_month)),
        "this year": (new_year, today),
        "last year": (new_year.replace(year=today.year - 1), add_days(new_year, -1)),
    }


def _apply_search(query, search):
    search = (search or "").lower()
    asked = search.split()
    for phrase, (first, last) in _relative_dates().items():
        pattern = rf"\b{phrase}\b"
        if re.search(pattern, search):
            query = query.where(taken >= first).where(taken < frappe.utils.add_days(last, 1))
            search = re.sub(pattern, " ", search)
    for person, name in frappe.get_all(
        "Photo Person",
        filters={"owner": frappe.session.user, "person_name": ["is", "set"]},
        fields=["name", "person_name"],
        as_list=True,
    ):
        if name.lower() in search:
            faces = frappe.qb.from_(Face).select(Face.file).where(Face.person == person)
            query = query.where(Node.name.isin(faces))
            search = search.replace(name.lower(), " ")
    free = []
    for token in search.split():
        if re.fullmatch(r"(19|20)\d\d", token):
            query = query.where(Year(taken) == int(token))
        elif month := next(
            (i for i, m in enumerate(MONTHS, 1) if len(token) >= 3 and m.startswith(token)), None
        ):
            query = query.where(Month(taken) == month)
        elif token in ("video", "videos"):
            query = query.where(Node.mime.like("video/%"))
        elif token in ("photo", "photos", "image", "images"):
            if len(asked) == 1:
                query = query.where(Node.mime.like("image/%"))
        else:
            free.append(token)
    terms = [token for token in free if token not in STOP_WORDS]
    if not terms and len(free) < len(asked):
        free = []
    if free:
        condition = None
        for token in terms or free:
            like = f"%{token}%"
            words = (
                Node.title.like(like)
                | Metadata.camera.like(like)
                | Metadata.place.like(like)
                | Metadata.labels.like(like)
                | Metadata.things.like(like)
                | Metadata.description.like(like)
                | Metadata.text.like(like)
            )
            condition = words if condition is None else condition & words
        if clip.available() and (similar := clip.matches(" ".join(free), _embeddings())):
            condition = condition | Node.name.isin(similar)
        query = query.where(condition)
    return query


def _embeddings():
    return (
        media_base(archived=None)
        .select(Metadata.name, Metadata.embedding)
        .where(Metadata.embedded == 1)
        .where(Metadata.embedding.isnotnull())
        .run()
    )


def page(query, start, limit, favourites_only=False):
    user = frappe.session.user
    root = drive.personal_root(create=False)
    query = (
        (query.join(Favourite) if favourites_only else query.left_join(Favourite))
        .on((Favourite.node == Node.name) & (Favourite.user == user))
        .left_join(User)
        .on(User.name == Node.owner)
        .select(
            Node.name,
            Node.title.as_("file_name"),
            Node.parent_node.as_("folder"),
            Node.size.as_("file_size"),
            Node.root,
            Node.creation,
            fn.Coalesce(Node.content_modified, Node.modified).as_("modified"),
            Node.owner,
            User.full_name.as_("owner_full_name"),
            User.user_image.as_("owner_image"),
            Favourite.name.as_("is_favourite"),
        )
        .orderby(Node.creation, order=Order.desc)
        .orderby(Node.title, order=Order.desc)
        .orderby(Node.name)
    )
    window = min(cint(limit) or PAGE_SIZE, MAX_PAGE_SIZE)
    cursor, rows, exhausted = cint(start), [], False
    while not exhausted and len(rows) < window:
        need = window - len(rows)
        batch = query.limit(need).offset(cursor).run(as_dict=True)
        cursor += len(batch)
        exhausted = len(batch) < need
        rows.extend(_visible(batch, root))
    protected = [row for row in rows if row.get("mime_type") == "application/octet-stream"]
    if protected:
        archived = set(frappe.get_all(
            "Photo Archive",
            filters={"user": user, "file": ["in", [row["name"] for row in protected]]},
            pluck="file",
        ))
        for row in protected:
            row["encrypted"] = 1
            row["archived"] = row["name"] in archived
        from photos.api.vault import attach_edits

        attach_edits(protected)
    missing = [row["name"] for row in rows if not row.get("metadata") and not row.get("encrypted")]
    if missing:
        enqueue_missing(missing)
    return {"rows": rows, "has_next": not exhausted, "next_start": cursor}


def _visible(rows, root):
    visible = []
    for row in rows:
        own = bool(root) and row.pop("root") == root
        if not own and not drive.can(row.name):
            continue
        row.own = int(own)
        row.read = 1
        row.write = int(own or drive.can(row.name, drive.EDIT))
        visible.append(row)
    return visible


@frappe.whitelist()
def timeline(
    start: int = 0,
    limit: int | None = None,
    search: str | None = None,
    camera: str | None = None,
    place: str | None = None,
    thing: str | None = None,
    encrypted: int = 0,
    local_search: int = 0,
    files: list[str] | str | None = None,
):
    files = [str(name) for name in _as_list(files) or []][:5000]
    filtered = search or camera or place or thing or files
    query = media_query(
        archived=None if filtered or cint(local_search) else False,
        encrypted=cint(encrypted) and (not filtered or bool(files)),
    )
    query = _apply_search(query, search)
    exact = []
    if camera:
        exact.append(Metadata.camera == camera)
    if place:
        exact.append(Metadata.place == place)
    if thing:
        condition = _collections().get(thing)
        exact.append(condition if condition is not None else Metadata.things.like(f"%{thing}%"))
    if files:
        query = query.where(Criterion.all(exact) | Node.name.isin(files) if exact else Node.name.isin(files))
    elif exact:
        query = query.where(Criterion.all(exact))
    result = page(query, start, limit)
    if cint(local_search):
        from photos.api.search import add_search_fields

        add_search_fields(result)
    if filtered and result["has_next"] and not cint(start):
        result["total"] = frappe.qb.from_(query).select(fn.Count("*")).run()[0][0]
    return result


@frappe.whitelist()
def recently_added(start: int = 0, limit: int | None = None, encrypted: int = 0):
    query = media_query(encrypted=cint(encrypted), order=Node.creation).select(Node.creation.as_("added"))
    return page(query, start, limit)


@frappe.whitelist()
def largest(start: int = 0, limit: int | None = None, encrypted: int = 0):
    space = Node.size + fn.Coalesce(Clip.size, 0)
    query = (
        media_query(encrypted=cint(encrypted), shared=False, archived=None, order=space)
        .left_join(Clip)
        .on(Clip.name == Metadata.live_video)
        .select(space.as_("space"))
    )
    return page(query, start, limit)


@frappe.whitelist()
def folders(encrypted: int = 0):
    options = {"archived": None, "libraries": True, "encrypted": cint(encrypted)}
    rows = (
        media_base(**options)
        .select(Node.parent_node.as_("folder"), fn.Count(Node.name).as_("count"), fn.Max(taken).as_("latest"))
        .groupby(Node.parent_node)
        .orderby(fn.Max(taken), order=Order.desc)
        .run(as_dict=True)
    )
    home = drive.personal_root(create=False)
    result = []
    for row in rows:
        if not row.folder or not can_access(row.folder, "read"):
            continue
        folder = frappe.db.get_value(drive.NODE, row.folder, ["title", "owner"], as_dict=True)
        cover = (
            media_query(**options)
            .where(Node.parent_node == row.folder)
            .orderby(Node.name, order=Order.desc)
            .limit(1)
            .select(Node.name, Node.title, fn.Coalesce(Node.content_modified, Node.modified).as_("modified"))
            .run(as_dict=True)
        )
        result.append(
            {
                "name": row.folder,
                "title": "Home" if row.folder == home else folder.title,
                "owner": folder.owner,
                "owner_name": frappe.utils.get_fullname(folder.owner),
                "count": row.count,
                "cover": cover[0].name if cover else None,
                "cover_modified": cover[0].modified if cover else None,
                "encrypted_title": cover[0].title if cover and cover[0].mime_type == "application/octet-stream" else None,
            }
        )
    return result


@frappe.whitelist()
def folder_photos(folder: str, start: int = 0, limit: int | None = None, encrypted: int = 0):
    if not can_access(folder, "read"):
        frappe.throw("You don't have access.", frappe.PermissionError)
    return page(media_query(encrypted=cint(encrypted), archived=None, libraries=True).where(Node.parent_node == folder), start, limit)


@frappe.whitelist()
def shared_libraries():
    from photos.api.albums import SHARING_SEEN

    user = frappe.session.user
    shown = timeline_libraries()
    seen = frappe.defaults.get_user_default(SHARING_SEEN, user)
    result = {}
    for row in _shared_grants():
        if not _is_library(row) or row.role < drive.READ or not can_access(row.name, "read"):
            continue
        files = media_base(archived=None, libraries=True).where(Node.parent_node == row.name)
        cover = files.select(Node.name).orderby(taken, order=Order.desc).limit(1).run()
        library = result.setdefault(
            row.name,
            {
                "name": row.name,
                "owner": row.owner,
                "owner_name": frappe.utils.get_fullname(row.owner),
                "count": files.select(fn.Count(Node.name)).run()[0][0],
                "cover": cover[0][0] if cover else None,
                "in_timeline": row.name in shown,
                "can_leave": False,
                "unseen": False,
            },
        )
        library["can_leave"] = library["can_leave"] or row.principal == user
        library["unseen"] = library["unseen"] or not seen or row.shared_on > frappe.utils.get_datetime(seen)
    return list(result.values())


@frappe.whitelist(methods=["POST"])
def show_library_in_timeline(folder: str, show: bool = True):
    if not any(row.name == folder and _is_library(row) for row in _shared_grants()):
        frappe.throw("You don't have access.", frappe.PermissionError)
    _set_timeline_library(folder, frappe.parse_json(show) if isinstance(show, str) else show)


def _set_timeline_library(folder, show):
    from photos.api.preferences import _save, get_preferences

    values = get_preferences(fresh=True)
    shown = [name for name in values["timeline_libraries"] if name != folder]
    if show:
        shown.append(folder)
    _save(values | {"timeline_libraries": shown})


@frappe.whitelist(methods=["POST"])
def leave_library(folder: str):
    user = frappe.session.user
    if not any(
        row.name == folder and _is_library(row) and row.principal == user and row.role >= drive.READ
        for row in _shared_grants()
    ):
        return
    with drive.as_user("Administrator"):
        drive.revoke(folder, user)
    _set_timeline_library(folder, False)


@frappe.whitelist()
def favourites(start: int = 0, limit: int | None = None, encrypted: int = 0):
    return page(media_query(encrypted=cint(encrypted)), start, limit, favourites_only=True)


@frappe.whitelist()
def archived(start: int = 0, limit: int | None = None, encrypted: int = 0):
    return page(media_query(encrypted=cint(encrypted), archived=True), start, limit)


EMPTY_TRASH_INLINE = 100


def _trash_scope(encrypted, include_hidden):
    return {
        "encrypted": cint(encrypted),
        "state": TRASHED,
        "shared": False,
        "archived": None,
        "hidden": None if include_hidden else False,
    }


def _trash_names(encrypted, include_hidden=False):
    return media_base(**_trash_scope(encrypted, include_hidden)).select(Node.name).run(pluck=True)


@frappe.whitelist()
def trash(start: int = 0, limit: int | None = None, encrypted: int = 0):
    from photos.api.hidden import _unlocked

    query = media_query(**_trash_scope(encrypted, _unlocked())).select(Node.trashed_at.as_("trashed_on"))
    return page(query, start, limit)


def library_media(user, state=None, *, root=None):
    root = root or drive.personal_root(user, create=False)
    if not root:
        return []
    query = (
        frappe.qb.from_(Node)
        .join(Container)
        .on(Container.name == Node.parent_node)
        .select(Node.name)
        .where(Node.root == root)
        .where(Node.kind == "file")
        .where(Container.kind != "document")
        .where(_is_media())
    )
    if state:
        query = query.where(Node.state == state)
    return query.run(pluck=True)


@frappe.whitelist(methods=["POST"])
def empty_trash(encrypted: int = 0):
    from photos.api.hidden import _unlocked

    # Background workers have their own session. Snapshot the request's authorized scope.
    include_hidden = _unlocked()
    names = _trash_names(encrypted, include_hidden)
    if len(names) > EMPTY_TRASH_INLINE:
        frappe.enqueue(
            "photos.api.photos.delete_trashed",
            queue="long",
            timeout=60 * 60,
            names=names,
            user=frappe.session.user,
            encrypted=cint(encrypted),
            include_hidden=include_hidden,
            job_id=f"photos-empty-trash-{frappe.session.user}-{cint(encrypted)}-{int(include_hidden)}",
            deduplicate=True,
        )
        return {"count": len(names), "queued": True}
    count = delete_trashed(names, frappe.session.user, encrypted, include_hidden)
    return {"count": count, "queued": False, "remaining": len(names) - count}


def delete_trashed(names, user, encrypted=0, include_hidden=False):
    from photos.utils.cleanup import forget_blobs, forget_rows

    if frappe.session.user != user:
        frappe.set_user(user)
    lock_user(user)
    names = sorted(set(names) & set(_trash_names(encrypted, include_hidden)))
    purged = drive.purge_trashed(names)["ok"]
    count = len(purged)
    companions = frappe.get_all("Photo Metadata", filters={"name": ["in", purged or [""]]}, pluck="live_video")
    if any(companions):
        library = set(library_media(user))
        if encrypted:
            from photos.api import vault

            linked = frappe.qb.from_(Metadata).select(Metadata.file).where(Metadata.live_of.isin(purged))
            library.update(vault._files().where(Node.name.isin(linked)).select(Node.name).run(pluck=True))
        purged.extend(drive.purge([name for name in companions if name in library])["ok"])
    forget_rows(purged)
    frappe.db.after_commit.add(lambda: forget_blobs(purged))
    frappe.publish_realtime("photos-trash-emptied", {"count": count}, user=user, after_commit=True)
    return count


@frappe.whitelist(methods=["POST"])
def set_archived(files: list[str] | str, archived: bool = True):
    files = names(files)
    archived = frappe.parse_json(archived) if isinstance(archived, str) else archived
    user = frappe.session.user
    frappe.db.delete("Photo Archive", {"user": user, "file": ["in", files]})
    if archived:
        for file in files:
            if can_access(file, "read"):
                frappe.get_doc({"doctype": "Photo Archive", "user": user, "file": file}).insert(
                    ignore_permissions=True
                )


@frappe.whitelist()
def months(encrypted: int = 0):
    return (
        media_base(encrypted=cint(encrypted))
        .select(Year(taken).as_("year"), Month(taken).as_("month"), fn.Count(Node.name).as_("count"))
        .groupby(Year(taken), Month(taken))
        .orderby(Year(taken), order=Order.desc)
        .orderby(Month(taken), order=Order.desc)
        .run(as_dict=True)
    )


@frappe.whitelist()
def scan_pending():
    from photos.smart import things

    waiting = Metadata.name.isnull()
    if clip.available():
        waiting = waiting | (fn.Coalesce(Metadata.embedded, 0) == 0)
    if things.available():
        waiting = waiting | (fn.Coalesce(Metadata.things_scanned, 0) == 0)
    return (
        media_base(shared=False, archived=None)
        .where(waiting)
        .where(Node.creation > frappe.utils.add_days(frappe.utils.now_datetime(), -1))
        .select(fn.Count("*"))
        .run()[0][0]
    )


@frappe.whitelist()
def has_media(encrypted: int = 0):
    return bool(media_base(archived=None, hidden=None, encrypted=cint(encrypted)).select(Node.name).limit(1).run())


@frappe.whitelist()
def memories(encrypted: int = 0):
    from photos.api.preferences import get_preferences

    preferences = get_preferences()
    if not preferences["memories"]:
        return []
    encrypted = bool(cint(encrypted))
    today = frappe.utils.getdate()
    key = memories_key(frappe.session.user, today, encrypted)
    picked = frappe.cache.get_value(key)
    if picked is None:
        picked = _pick_memories(today, preferences, encrypted)
        frappe.cache.set_value(key, picked, expires_in_sec=MEMORIES_SECONDS)
    if not picked:
        return []
    rows = {
        row["name"]: row
        for row in page(media_query(encrypted=encrypted).where(Node.name.isin(picked)), 0, 60)["rows"]
    }
    window = {(day.month, day.day): day.year for day in _memory_days(today)}
    years = {}
    for name in picked:
        if row := rows.get(name):
            date = row["taken"]
            years_ago = window.get((date.month, date.day), today.year) - date.year
            years.setdefault(years_ago, []).append(row)
    seen = _seen_memories()
    found = [
        {
            "year": today.year - years_ago,
            "years_ago": years_ago,
            "photos": photos[:12],
            "seen": all(photo["name"] in seen for photo in photos[:12]),
        }
        for years_ago, photos in sorted(years.items())
    ]
    return sorted(found, key=lambda memory: memory["seen"])


@frappe.whitelist(methods=["POST"])
def mark_memories_seen(files: list[str] | str):
    files = json.loads(files) if isinstance(files, str) else files
    seen = _seen_memories(fresh=True)
    today = str(frappe.utils.getdate())
    seen.update({name: today for name in files[:100] if isinstance(name, str)})
    frappe.defaults.set_user_default(MEMORIES_SEEN, json.dumps(seen))


def _seen_memories(fresh=False):
    saved = saved_default(MEMORIES_SEEN) if fresh else frappe.defaults.get_user_default(MEMORIES_SEEN)
    seen = json.loads(saved or "{}")
    since = str(frappe.utils.add_days(frappe.utils.getdate(), -SEEN_DAYS))
    return {name: day for name, day in seen.items() if day >= since}


MEMORIES_SECONDS = 24 * 60 * 60
MEMORIES_SEEN = "photos_memories_seen"
SEEN_DAYS = 7


def memories_key(user, day, encrypted=False):
    return f"photos:memories:{user}:{day}" + (":all" if encrypted else "")


def forget_memories(user):
    for encrypted in (False, True):
        frappe.cache.delete_value(memories_key(user, frappe.utils.getdate(), encrypted))


def _memory_days(today):
    return [frappe.utils.add_days(today, offset) for offset in range(-3, 4)]


def _pick_memories(today, preferences, encrypted=False):
    query = media_query(encrypted=encrypted)
    if hidden := preferences["memory_hidden_people"]:
        query = query.where(
            Node.name.notin(frappe.qb.from_(Face).select(Face.file).where(Face.person.isin(hidden)))
        )
    if removed := preferences["memory_removed"]:
        query = query.where(Node.name.notin(removed))
    query = query.where(
        Criterion.any(
            [
                (Year(taken) < day.year) & (Month(taken) == day.month) & (DayOfMonth(taken) == day.day)
                for day in _memory_days(today)
            ]
        )
    )
    return [row["name"] for row in page(query, 0, 60)["rows"]]


@frappe.whitelist()
def places():
    query = media_query().where((Metadata.latitude != 0) | (Metadata.longitude != 0))
    rows = page(query, 0, 1000)["rows"]
    groups = {}
    for row in rows:
        key = row.get("place") or (round(row["latitude"], 1), round(row["longitude"], 1))
        group = groups.setdefault(
            key,
            {
                "place": row.get("place"),
                "latitude": row["latitude"],
                "longitude": row["longitude"],
                "count": 0,
                "cover": row["name"],
            },
        )
        group["count"] += 1
    return sorted(groups.values(), key=lambda g: -g["count"])


def _collections():
    return {
        "Screenshots": Node.title.like("%screenshot%") | Node.title.like("%screen shot%"),
        "Documents": fn.Length(Metadata.text) >= 20,
    }


def things_summary():
    rows = (
        media_base()
        .where(Metadata.things.isnotnull() & (Metadata.things != ""))
        .select(Node.name, Metadata.things)
        .orderby(taken, order=Order.desc)
        .orderby(Node.name, order=Order.desc)
        .limit(2000)
        .run(as_dict=True)
    )
    summary = {}
    for row in rows:
        for thing in row.things.split(", "):
            entry = summary.setdefault(thing, {"thing": thing, "count": 0, "cover": row.name})
            entry["count"] += 1
    collections = []
    for title, condition in _collections().items():
        found = (
            media_base()
            .where(condition)
            .select(fn.Count(Node.name).as_("count"), fn.Max(Node.name).as_("cover"))
            .run(as_dict=True)[0]
        )
        if found["count"]:
            collections.append({"thing": title, "count": found["count"], "cover": found["cover"]})
    return collections + sorted(summary.values(), key=lambda entry: -entry["count"])


@frappe.whitelist()
def explore():
    cameras = (
        media_base()
        .where(Metadata.camera.isnotnull())
        .select(
            Metadata.camera.as_("camera"), fn.Max(Node.name).as_("cover"), fn.Count(Node.name).as_("count")
        )
        .groupby(Metadata.camera)
        .orderby(fn.Count(Node.name), order=Order.desc)
        .orderby(Metadata.camera)
        .limit(12)
    )
    videos = (
        media_base()
        .where(Node.mime.like("video/%"))
        .select(fn.Count(Node.name).as_("count"), fn.Max(Node.name).as_("cover"))
    )
    return {
        "places": places()[:12],
        "things": things_summary(),
        "cameras": cameras.run(as_dict=True),
        "videos": videos.run(as_dict=True)[0],
    }


@frappe.whitelist(methods=["POST"])
def get_upload_folder():
    return drive.library_folder()


@frappe.whitelist()
def existing_uploads(items: list[dict] | str):
    items = _as_list(items)
    names = [item["name"] for item in items][:5000]
    rows = frappe.get_all(
        drive.NODE,
        filters={
            "root": drive.personal_root(create=False) or "",
            "state": ACTIVE,
            "kind": "file",
            "title": ["in", names or [""]],
        },
        fields=["title", "size"],
    )
    found = {(row.title, int(row.size or 0)) for row in rows}
    return [item["key"] for item in items if (item["name"], int(item["size"])) in found]


@frappe.whitelist()
def library_folder():
    name = get_upload_folder()
    folder = frappe.db.get_value(drive.NODE, name, ["name", "title", "owner"], as_dict=True)
    return {**folder, "file_name": folder.title, "is_folder": 1, "write": 1, "upload": 1}


@frappe.whitelist(methods=["POST"])
def save_to_library(files: list[str] | str, album: str | None = None):
    from photos.api.albums import can_read, can_take
    from photos.utils.library import add_file
    from photos.utils.takeout import _existing

    files = names(files)
    root = drive.personal_root()
    saved = []
    for name in files:
        if not can_read(name, album):
            frappe.throw("You don't have access to one of these photos.", frappe.PermissionError)
        if not can_take(name, album):
            frappe.throw("Downloads are turned off for this album.", frappe.PermissionError)
        file = frappe.db.get_value(drive.NODE, name, ["title", "kind", "root", "blob"], as_dict=True)
        if not file or file.kind != "file" or file.root == root:
            continue
        source = f"saved:{name}:{file.blob}"
        if existing := _existing([source], frappe.session.user).get(source):
            saved.append(existing)
            continue
        taken_on = frappe.db.get_value("Photo Metadata", name, "taken_on") or frappe.utils.now_datetime()
        with drive.local_copy(name, system=True) as original, tempfile.TemporaryDirectory() as folder:
            copy = Path(folder) / (Path(file.title.replace("\\", "/")).name.strip(". ") or "photo")
            shutil.copyfile(original, copy)
            stored = add_file(copy, frappe.session.user, taken_on)
        frappe.db.set_value("Photo Metadata", stored, "source", source, update_modified=False)
        saved.append(stored)
    return saved


@frappe.whitelist(allow_guest=True)
def get_details(name: str, album: str | None = None):
    from photos.api.albums import can_read, link_only, readable_albums

    if not can_read(name, album):
        frappe.throw("You don't have access.", frappe.PermissionError)
    file = frappe.db.get_value(
        drive.NODE,
        name,
        [
            "name",
            "title as file_name",
            "size as file_size",
            "mime as mime_type",
            "parent_node as folder",
            "owner",
            "creation",
        ],
        as_dict=True,
    )
    file.owner_name = frappe.db.get_value("User", file.owner, "full_name")
    if album:
        item = frappe.db.get_value(
            "Photo Album Item", {"album": album, "file": name}, ["owner", "added_by_name"], as_dict=True
        )
        if item:
            file.added_by = item.added_by_name or frappe.db.get_value("User", item.owner, "full_name")
    file.metadata = frappe.db.get_value(
        "Photo Metadata",
        name,
        [
            "taken_on",
            "date_from_file",
            "width",
            "height",
            "duration",
            "camera",
            "latitude",
            "longitude",
            "place",
            "labels",
            "description",
        ],
        as_dict=True,
    )
    if frappe.session.user == "Guest" or not photo_access(name).get("read"):
        file.update(folder=None, owner=None, albums=[])
        if album and link_only(album):
            file.update(owner_name=None, added_by=item.added_by_name if item else None)
        if file.metadata:
            file.metadata.update(latitude=None, longitude=None, place=None)
        return file

    file.folder_title = frappe.db.get_value(drive.NODE, file.folder, "title")
    if file.folder == drive.personal_root(create=False):
        file.folder_title = "Home"
    file.albums = frappe.get_all(
        "Photo Album Item",
        filters={"file": name, "album": ["in", readable_albums() or [""]]},
        pluck="album",
    )
    file.archived = frappe.db.exists("Photo Archive", {"user": frappe.session.user, "file": name})
    original = frappe.db.get_value("Photo Metadata", name, "edited_from")
    if original and frappe.db.get_value(drive.NODE, original, "state") == ACTIVE and can_read(original, None):
        file.original = (
            page(media_query(archived=None, libraries=True).where(Node.name == original), 0, 1)["rows"]
            or [None]
        )[0]
    return file


def _as_list(value):
    return json.loads(value) if isinstance(value, str) else value


@frappe.whitelist()
def duplicates(threshold: int = 8):
    threshold = min(24, max(4, cint(threshold)))
    rows = (
        media_base(shared=False, archived=None)
        .select(
            Node.name,
            Node.title.as_("file_name"),
            Node.mime.as_("mime_type"),
            Metadata.duration,
            Node.size.as_("file_size"),
            Node.creation,
            Metadata.name.as_("metadata"),
            Metadata.phash,
            Metadata.width,
            Metadata.height,
            taken.as_("taken"),
        )
        .run(as_dict=True)
    )
    for row in rows:
        if row.metadata and len(row.phash or "") != HASH_SIZE * HASH_SIZE // 4:
            row.phash = file_hash(row.name)
            if row.phash:
                frappe.db.set_value("Photo Metadata", row.metadata, "phash", row.phash, update_modified=False)

    hashed = [row for row in rows if row.phash]
    parent = list(range(len(hashed)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    import numpy as np

    threshold = int(threshold)
    values = [int(row.phash, 16) for row in hashed]
    words = np.array(
        [[(value >> (64 * part)) & 0xFFFFFFFFFFFFFFFF for part in range(4)] for value in values],
        dtype=np.uint64,
    ).reshape(-1, 4)
    slices = threshold + 1
    width = -(-HASH_SIZE * HASH_SIZE // slices)
    buckets = {}
    for index, value in enumerate(values):
        for part in range(slices):
            buckets.setdefault((part, (value >> (part * width)) & ((1 << width) - 1)), []).append(index)
    for members in buckets.values():
        if len(members) < 2:
            continue
        members = np.array(members)
        block = words[members]
        for position in range(len(members) - 1):
            distance = np.bitwise_count(block[position + 1 :] ^ block[position]).sum(axis=1)
            for other in members[position + 1 :][distance <= threshold]:
                i, j = int(members[position]), int(other)
                if find(i) != find(j) and _same_kind(hashed[i], hashed[j]):
                    parent[find(i)] = find(j)

    groups = {}
    for index, row in enumerate(hashed):
        groups.setdefault(find(index), []).append(row)
    result = []
    for group in groups.values():
        if len(group) < 2:
            continue
        group.sort(key=lambda r: (-(r.width or 0) * (r.height or 0), -(r.file_size or 0), r.creation))
        result.append(group)
    return sorted(result, key=lambda g: g[0].taken, reverse=True)


def _same_kind(a, b):
    a_video, b_video = a.mime_type.startswith("video/"), b.mime_type.startswith("video/")
    if a_video != b_video:
        return False
    return not a_video or abs((a.duration or 0) - (b.duration or 0)) <= 1


@frappe.whitelist()
def photo_row(name: str, encrypted: int = 0):
    from photos.api.albums import can_read

    if not can_read(name, None):
        frappe.throw("You don't have access.", frappe.PermissionError)
    rows = page(media_query(encrypted=cint(encrypted), archived=None, libraries=True).where(Node.name == name), 0, 1)["rows"]
    return rows[0] if rows else None
