import math
from datetime import datetime

import frappe

from photos import drive

EXIF_IFD = 0x8769
GPS_IFD = 0x8825
ORIENTATION = 0x0112
DATETIME = 0x0132
DATETIME_ORIGINAL = 0x9003
MAKE = 0x010F
MODEL = 0x0110
ROTATED_ORIENTATIONS = {5, 6, 7, 8}
HASH_SIZE = 16


def enqueue_extract(doc, method=None):
    from photos.utils.formats import is_raw

    if frappe.flags.photos_inline_extract or doc.kind != "file" or doc.get("is_template"):
        return
    if not drive.is_media(doc.mime) and not is_raw(doc.title):
        return
    if frappe.db.get_value(drive.NODE, doc.parent_node, "kind") == "document":
        return
    _enqueue(doc.name, enqueue_after_commit=True)


def enqueue_missing(names):
    for name in names:
        if not _enqueue(name):
            break


def _enqueue(name, **kwargs):
    try:
        frappe.enqueue(
            "photos.utils.metadata.extract",
            file_name=name,
            commit=True,
            queue="short",
            deduplicate=True,
            job_id=f"photo-metadata::{name}",
            **kwargs,
        )
    except frappe.QueueOverloaded:
        return False
    return True


def extract(file_name, commit=False):
    from photos.utils import formats

    if frappe.db.exists("Photo Metadata", file_name):
        return
    file = formats.get_file(file_name)
    if not file or file.kind != "file" or not file.size:
        return

    data = {}
    with formats.source(file, system=True, missing_ok=True) as path:
        if path:
            try:
                if formats.is_image(file):
                    data = _image_metadata(str(path), file.title)
                elif formats.is_video(file):
                    data = _video_metadata(str(path))
            except Exception:
                frappe.log_error(f"Photo metadata extraction failed for {file_name}")

        if not data.get("taken_on"):
            data.update(taken_on=file.content_modified or file.creation, date_from_file=1)
        frappe.get_doc({"doctype": "Photo Metadata", "file": file_name, **data}).insert(
            ignore_permissions=True, ignore_if_duplicate=True
        )
        if commit:
            frappe.db.commit()
            frappe.publish_realtime("photos-metadata-ready", user=file.owner)
        if path:
            _prepare_formats(file, path)
    from photos.smart.scan import safe_enrich

    if not commit:
        return safe_enrich(file_name)
    if not enqueue_enrich([file_name]):
        safe_enrich(file_name, retry=True)


def enqueue_enrich(names):
    for name in names:
        try:
            frappe.enqueue(
                "photos.smart.scan.safe_enrich",
                name=name,
                retry=True,
                queue="long",
                deduplicate=True,
                job_id=f"photo-enrich::{name}",
            )
        except frappe.QueueOverloaded:
            return False
    return True


def _prepare_formats(file, path):
    from photos.utils import formats

    try:
        if formats.is_video(file):
            if formats.needs_display_video(path):
                formats.enqueue_display_video(file.name)
            else:
                formats.mark_plain_video(file.name)
        if formats.is_image(file) and formats.extract_motion_clip(file, path):
            frappe.db.set_value("Photo Metadata", file.name, "motion_photo", 1, update_modified=False)
        pair_live_photo(file)
        if formats.needs_view_image(file):
            formats.view_image(file, path)
    except Exception:
        frappe.log_error(f"Photos could not prepare {file.name}")


LIVE_IMAGES = {"heic", "heif", "jpg", "jpeg"}
LIVE_VIDEOS = {"mov", "mp4"}
LIVE_MAX_SECONDS = 5


def pair_live_photo(file):
    from pathlib import PurePosixPath

    from photos.utils.formats import extension

    ext = extension(file.title)
    if ext not in LIVE_IMAGES | LIVE_VIDEOS:
        return
    stem = PurePosixPath(file.title).stem
    partners = frappe.get_all(
        drive.NODE,
        filters={
            "parent_node": file.parent_node,
            "owner": file.owner,
            "state": "Active",
            "kind": "file",
            "name": ["!=", file.name],
            "title": ["like", f"{stem}.%"],
        },
        fields=["name", "title"],
    )
    for partner in partners:
        other = extension(partner.title)
        if PurePosixPath(partner.title).stem.lower() != stem.lower():
            continue
        image, video = (file.name, partner.name) if ext in LIVE_IMAGES else (partner.name, file.name)
        if (ext in LIVE_IMAGES) == (other in LIVE_IMAGES) or other not in LIVE_IMAGES | LIVE_VIDEOS:
            continue
        duration = frappe.db.get_value("Photo Metadata", video, "duration")
        if not duration or duration > LIVE_MAX_SECONDS or not frappe.db.exists("Photo Metadata", image):
            continue
        frappe.db.set_value("Photo Metadata", image, "live_video", video, update_modified=False)
        frappe.db.set_value("Photo Metadata", video, "live_of", image, update_modified=False)
        return


def _image_metadata(path, file_name=None):
    from PIL import Image

    from photos.utils.formats import MAX_PIXELS, is_raw, open_image

    if is_raw(file_name or path):
        image = open_image(path, file_name)
        width, height = image.size
        phash = image_hash(image)
        try:
            with Image.open(path) as tiff:
                exif = tiff.getexif()
        except Exception:
            exif = Image.Exif()
        exif.pop(ORIENTATION, None)
    else:
        with Image.open(path) as image:
            width, height = image.size
            exif = image.getexif()
            phash = image_hash(image) if width * height <= MAX_PIXELS else None

    if exif.get(ORIENTATION) in ROTATED_ORIENTATIONS:
        width, height = height, width

    details = exif.get_ifd(EXIF_IFD)
    camera = camera_name(" ".join(filter(None, [exif.get(MAKE), exif.get(MODEL)])))
    latitude, longitude = _gps(exif.get_ifd(GPS_IFD))
    return {
        "width": width,
        "height": height,
        "taken_on": _exif_datetime(details.get(DATETIME_ORIGINAL) or exif.get(DATETIME)),
        "camera": camera[:140] or None,
        "latitude": latitude,
        "longitude": longitude,
        "phash": phash,
    }


def camera_name(text):
    words = text.split()
    for index, word in enumerate(words[1:], 1):
        if word.lower() == words[0].lower():
            return " ".join(words[index:])
    return " ".join(words)


def _video_metadata(path):
    import av

    from photos.utils.formats import _rotation

    with av.open(path) as container:
        stream = container.streams.video[0]
        width, height = stream.width, stream.height
        created = container.metadata.get("creation_time")
        duration = container.duration / 1_000_000 if container.duration else None
        if _rotation(container, stream) in (90, 270):
            width, height = height, width
        phash = _video_hash(container, stream, duration)

    taken_on = None
    if created:
        try:
            taken_on = datetime.fromisoformat(created.replace("Z", "+00:00"))
            if taken_on.tzinfo:
                taken_on = frappe.utils.convert_utc_to_system_timezone(taken_on).replace(tzinfo=None)
        except ValueError:
            pass
    return {"width": width, "height": height, "duration": duration, "taken_on": taken_on, "phash": phash}


def _video_hash(container, stream, duration):
    try:
        container.seek(int((duration or 0) / 2 / stream.time_base), stream=stream)
        frame = next(container.decode(stream))
        return image_hash(frame.to_image())
    except Exception:
        return None


def image_hash(image):
    from PIL import ImageOps

    from photos.utils.formats import upright

    small = upright(image).convert("L").resize((HASH_SIZE + 1, HASH_SIZE))
    pixels = small.tobytes()
    bits = 0
    for row in range(HASH_SIZE):
        for col in range(HASH_SIZE):
            index = row * (HASH_SIZE + 1) + col
            bits = (bits << 1) | (pixels[index] > pixels[index + 1])
    return f"{bits:0{HASH_SIZE * HASH_SIZE // 4}x}"


def file_hash(file_name):
    from PIL import Image

    from photos.utils import formats

    file = formats.get_file(file_name)
    if not file:
        return None
    try:
        with formats.source(file, system=True) as path:
            if formats.is_video(file):
                import av

                with av.open(str(path)) as container:
                    stream = container.streams.video[0]
                    duration = container.duration / 1_000_000 if container.duration else 0
                    return _video_hash(container, stream, duration)
            with Image.open(path) as image:
                return image_hash(image)
    except Exception:
        return None


def _exif_datetime(value):
    if not value:
        return None
    try:
        return datetime.strptime(str(value).strip("\x00 "), "%Y:%m:%d %H:%M:%S")
    except ValueError:
        return None


def _gps(gps):
    def to_degrees(values, ref):
        degrees = float(values[0]) + float(values[1]) / 60 + float(values[2]) / 3600
        return -degrees if ref in ("S", "W") else degrees

    try:
        latitude, longitude = to_degrees(gps[2], gps[1]), to_degrees(gps[4], gps[3])
    except KeyError, IndexError, TypeError, ZeroDivisionError:
        return None, None
    if (
        not (math.isfinite(latitude) and math.isfinite(longitude))
        or abs(latitude) > 90
        or abs(longitude) > 180
    ):
        return None, None
    return latitude, longitude
