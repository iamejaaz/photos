import frappe
from frappe.desk.doctype.notification_log.notification_log import enqueue_create_notification

from photos import drive
from photos.utils.export import delete_expired
from photos.utils.formats import derived_path

FILE_ROWS = (
    "Photo Face",
    "Photo Metadata",
    "Photo Album Item",
    "Photo Album Activity",
    "Photo Archive",
    "Photo Hidden",
)
SHARED_ALBUMS = "photos-shared-albums"


def sweep_missing():
    missing = set()
    for doctype in FILE_ROWS:
        missing.update(
            frappe.db.sql_list(
                f"""
                select distinct row.file from `tab{doctype}` row
                left join `tabDrive Node` node on node.name = row.file
                where row.file is not null and node.name is null
                """
            )
        )
    missing = sorted(missing | _purge_companions(sorted(missing)))
    forget_rows(missing)
    restore_album_folders()
    frappe.db.commit()
    delete_expired()
    folder = derived_path("x", "").parent
    copies = {path.name.split(".", 1)[0] for path in folder.iterdir()}
    gone = set(missing) | (copies - _existing(copies))
    forget_blobs(sorted(gone))
    return {"rows": len(missing), "copies": len(gone)}


def restore_album_folders():
    from photos.api.albums import _shares
    from photos.photos.doctype.photo_album.photo_album import create_node

    album, node = frappe.qb.DocType("Photo Album"), frappe.qb.DocType("Drive Node")
    rows = (
        frappe.qb.from_(album)
        .left_join(node)
        .on(node.name == album.node)
        .where(album.node.isnotnull() & node.name.isnull())
        .select(album.name, album.owner, album.title)
        .run()
    )
    shared = set(frappe.cache.get_value(SHARED_ALBUMS) or [])
    waiting = set()
    restored = {}
    for name, owner, title in rows:
        try:
            folder = create_node(owner, title)
            frappe.db.set_value("Photo Album", name, "node", folder, update_modified=False)
        except Exception:
            frappe.log_error(f"Photos could not restore the folder of album {name}")
            waiting.add(name)
            continue
        if folder and name in shared:
            restored.setdefault(owner, []).append(name)
    for owner, names in restored.items():
        _ask_to_share_again(names, owner)
    owners = dict(frappe.get_all("Photo Album", fields=["name", "owner"], as_list=True))
    current = {row.album for row in _shares(None) if row.principal != owners.get(row.album)}
    frappe.cache.set_value(SHARED_ALBUMS, list(current | (shared & waiting)))


def _ask_to_share_again(albums, owner):
    one = len(albums) == 1
    enqueue_create_notification(
        owner,
        {
            "type": "Alert",
            "document_type": "Photo Album",
            "document_name": albums[0],
            "link": f"/photos/albums/{albums[0]}" if one else "/photos/albums",
            "from_user": owner,
            "subject": frappe._(
                "The folder of a shared album was deleted in Drive. Share the album again so others can open it."
            )
            if one
            else frappe._(
                "The folders of {0} shared albums were deleted in Drive. Share the albums again so others can open them."
            ).format(len(albums)),
        },
    )


def _existing(names):
    names = list(names)
    found = set()
    for start in range(0, len(names), 500):
        found.update(
            frappe.get_all(drive.NODE, filters={"name": ["in", names[start : start + 500]]}, pluck="name")
        )
    return found


def _purge_companions(stills):
    purged = set()
    for start in range(0, len(stills), 500):
        companions = frappe.get_all(
            "Photo Metadata",
            filters={"name": ["in", stills[start : start + 500]], "live_video": ["is", "set"]},
            pluck="live_video",
        )
        for companion in companions:
            owner = drive.owner_of(companion)
            if not owner:
                continue
            try:
                with drive.as_user(owner):
                    if drive.purge([companion]).get("ok"):
                        purged.add(companion)
            except Exception:
                frappe.log_error(f"Photos could not delete the live video {companion}")
    return purged


def forget_rows(names):
    from photos.smart.faces import lock_people, recompute

    for start in range(0, len(names), 500):
        batch = names[start : start + 500]
        people = frappe.get_all("Photo Face", filters={"file": ["in", batch]}, pluck="person", distinct=True)
        lock_people(filter(None, people))
        for doctype in FILE_ROWS:
            frappe.db.delete(doctype, {"file": ["in", batch]})
        for person in filter(None, people):
            recompute(person)
        for field in ("live_video", "live_of", "edited_from"):
            frappe.db.set_value("Photo Metadata", {field: ["in", batch]}, field, None, update_modified=False)
        frappe.db.set_value("Photo Album", {"cover": ["in", batch]}, "cover", None, update_modified=False)


def forget_blobs(names):
    folder = derived_path("x", "").parent
    for name in names:
        for path in folder.glob(f"{name}.*"):
            path.unlink(missing_ok=True)


@frappe.whitelist(methods=["POST"])
def purge_removed():
    frappe.only_for("System Manager")
    frappe.enqueue(
        "photos.utils.cleanup.sweep_missing",
        queue="long",
        timeout=60 * 60,
        job_id="photos-sweep-missing",
        deduplicate=True,
    )
