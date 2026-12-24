from datetime import timedelta

import frappe
from frappe.rate_limiter import rate_limit
from frappe.utils import get_datetime

from photos import drive
from photos.api.albums import can_take
from photos.smart import places
from photos.utils import names as name_list

METADATA = "Photo Metadata"


@frappe.whitelist(methods=["POST"])
def edit_date(files: list[str] | str, taken_on: str | None = None, shift_minutes: int | None = None):
    names = _writable(files)
    if not taken_on and not shift_minutes:
        frappe.throw("Pick a date or how much to shift by.")
    for name in names:
        current = frappe.db.get_value(METADATA, name, "taken_on") or frappe.db.get_value(
            drive.NODE, name, "creation"
        )
        value = get_datetime(taken_on) if taken_on else current + timedelta(minutes=int(shift_minutes))
        frappe.db.set_value(METADATA, name, {"taken_on": value, "date_from_file": 0}, update_modified=False)
    return len(names)


@frappe.whitelist(methods=["POST"])
def edit_location(
    files: list[str] | str,
    latitude: float | None = None,
    longitude: float | None = None,
    place: str | None = None,
):
    names = _writable(files)
    if latitude is None or longitude is None:
        values = {"latitude": 0, "longitude": 0, "place": None, "country": None}
    else:
        found = places.lookup(float(latitude), float(longitude))
        label = f"{found['city']}, {found['country']}" if found else place
        values = {
            "latitude": float(latitude),
            "longitude": float(longitude),
            "place": label,
            "country": found["country"] if found else (place or "").rsplit(", ", 1)[-1] or None,
        }
    for name in names:
        frappe.db.set_value(METADATA, name, values, update_modified=False)
    return len(names)


@frappe.whitelist(methods=["POST"])
def edit_caption(file: str, caption: str | None = None):
    _writable([file])
    caption = frappe.utils.sanitize_html((caption or "").strip()[:2000]) or None
    frappe.db.set_value(METADATA, file, "description", caption, update_modified=False)
    return caption


@frappe.whitelist()
def search_places(query: str):
    return places.search(query)


def _writable(files):
    from photos.utils.metadata import extract

    names = name_list(files)
    for name in names:
        if not drive.can(name, drive.EDIT) or frappe.db.get_value(drive.NODE, name, "mime") == "application/octet-stream":
            frappe.throw("You can only edit your own photos.", frappe.PermissionError)
        if not frappe.db.exists(METADATA, name):
            extract(name)
    return names


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=30, seconds=60 * 60, user_based=True)
def trim_video(
    file: str,
    start: float | None = None,
    end: float | None = None,
    mute: int = 0,
    album: str | None = None,
    ranges: str | list | None = None,
):
    from photos.api.albums import _require, can_read

    if ranges:
        parts = frappe.parse_json(ranges) if isinstance(ranges, str) else ranges
        if not isinstance(parts, list) or not 0 < len(parts) <= 100:
            frappe.throw("Choose the parts of the video to keep.")
        kept = sorted((max(0.0, float(a)), float(b)) for a, b in parts)
        if any(b <= a for a, b in kept) or any(kept[i][1] > kept[i + 1][0] for i in range(len(kept) - 1)):
            frappe.throw("The parts to keep overlap.")
    else:
        kept = [(max(0.0, float(start or 0)), float(end or 0))]
    if sum(b - a for a, b in kept) < 0.5:
        frappe.throw("Keep at least half a second.")
    if not can_read(file, None) or not (frappe.db.get_value(drive.NODE, file, "mime") or "").startswith(
        "video/"
    ):
        frappe.throw("You can only trim videos you can see.", frappe.PermissionError)
    if album:
        _require(album, "write")
    frappe.enqueue(
        "photos.api.edit.build_trim",
        queue="long",
        timeout=3600,
        file=file,
        start=kept[0][0],
        end=kept[-1][1],
        ranges=kept,
        mute=int(mute or 0),
        user=frappe.session.user,
        album=album,
    )


def build_trim(file, start, end, user, mute=0, album=None, ranges=None):
    import tempfile
    from datetime import timedelta
    from pathlib import Path

    from photos.api.albums import add_to_album
    from photos.utils import formats
    from photos.utils.library import add_file

    frappe.set_user(user)
    try:
        source = formats.get_file(file)
        taken = frappe.db.get_value(METADATA, file, "taken_on") or frappe.utils.now_datetime()
        parent = source.parent_node if drive.can(source.parent_node, drive.UPLOAD) else None
        stem = Path(source.title).stem
        with tempfile.TemporaryDirectory() as folder, formats.source(source) as path:
            target = Path(folder) / f"{stem}-trimmed.mp4"
            formats.transcode(path, target, start=start, end=end, mute=bool(mute), ranges=ranges)
            name = add_file(target, user, get_datetime(taken) + timedelta(seconds=start), parent)
        if album:
            add_to_album(album, [name])
        frappe.db.commit()
        frappe.publish_realtime("photos-trim-ready", {"name": name}, user=user)
    except Exception:
        frappe.db.rollback()
        frappe.log_error("Photos video trim failed")
        frappe.publish_realtime("photos-trim-failed", {"name": file}, user=user)


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=30, seconds=60 * 60, user_based=True)
def export_frame(file: str, at: float):
    import tempfile
    from datetime import timedelta
    from pathlib import Path

    from photos.api.albums import can_read
    from photos.utils import formats
    from photos.utils.library import add_file

    source = formats.get_file(file)
    if not source or not can_read(file, None) or not formats.is_video(source):
        frappe.throw("You can only save frames from videos you can see.", frappe.PermissionError)
    at = max(0.0, float(at))
    with formats.source(source) as path:
        image = formats.video_frame(path, at)
    if image is None:
        frappe.throw("Could not read that frame.")
    taken = frappe.db.get_value(METADATA, file, "taken_on") or frappe.utils.now_datetime()
    parent = source.parent_node if drive.can(source.parent_node, drive.UPLOAD) else None
    with tempfile.TemporaryDirectory() as folder:
        target = Path(folder) / f"{Path(source.title).stem}-frame.jpg"
        image.convert("RGB").save(target, "JPEG", quality=92)
        return add_file(target, frappe.session.user, get_datetime(taken) + timedelta(seconds=at), parent)


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=30, seconds=60 * 60, user_based=True)
def create_animation(files: list[str] | str, album: str | None = None):
    import tempfile
    from pathlib import Path

    from PIL import Image

    from photos.api.albums import can_read
    from photos.utils import formats
    from photos.utils.library import add_file

    names = name_list(files)
    rows = frappe.get_all(
        drive.NODE,
        filters={"name": ["in", names], "kind": "file", "mime": ["like", "image/%"]},
        fields=["name", "title"],
    )
    if any(not can_read(row.name, album) for row in rows):
        frappe.throw("You don't have access to one of these photos.", frappe.PermissionError)
    if any(not can_take(row.name, album) for row in rows):
        frappe.throw("Downloads are turned off for this album.", frappe.PermissionError)
    if not 2 <= len(rows) <= 50:
        frappe.throw("Pick between 2 and 50 photos for an animation.")
    taken = dict(
        frappe.get_all(
            METADATA,
            filters={"file": ["in", [row.name for row in rows]]},
            fields=["file", "taken_on"],
            as_list=True,
        )
    )
    rows.sort(key=lambda row: str(taken.get(row.name) or ""))
    frames = []
    for row in rows:
        system = not drive.can(row.name, drive.READ)
        with formats.source(row, system) as path, formats.open_image(path, row.title, 720) as image:
            image = image.convert("RGB")
            image.thumbnail((720, 720))
            frames.append(image.copy())
    width, height = frames[0].size
    canvas = [Image.new("RGB", (width, height), "black") for _ in frames]
    for frame, background in zip(frames, canvas, strict=True):
        frame.thumbnail((width, height))
        background.paste(frame, ((width - frame.width) // 2, (height - frame.height) // 2))
    with tempfile.TemporaryDirectory() as folder:
        target = Path(folder) / "Animation.gif"
        canvas[0].save(target, save_all=True, append_images=canvas[1:], duration=450, loop=0, optimize=True)
        latest = max(
            (get_datetime(value) for value in taken.values() if value), default=frappe.utils.now_datetime()
        )
        return add_file(target, frappe.session.user, latest)


@frappe.whitelist(methods=["POST"])
def mark_edited(file: str, original: str):
    from photos.api.albums import can_read

    if not can_read(original, None):
        frappe.throw("You don't have access to the original.", frappe.PermissionError)
    for attempt in range(3):
        try:
            _writable([file])
            kept = frappe.db.get_value(
                METADATA,
                original,
                ["taken_on", "date_from_file", "camera", "latitude", "longitude", "place", "country"],
                as_dict=True,
            )
            values = {key: value for key, value in (kept or {}).items() if value is not None}
            frappe.db.set_value(METADATA, file, {**values, "edited_from": original}, update_modified=False)
            return
        except frappe.QueryDeadlockError:
            if attempt == 2:
                raise
            frappe.db.rollback()
