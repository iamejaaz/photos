import frappe
from werkzeug.utils import send_file

from photos import drive
from photos.api.albums import can_read, can_take
from photos.utils import formats

LARGE_THUMBNAIL = 1024


def _file(entity_name, album):
    if not can_read(entity_name, album):
        frappe.throw("No permission", frappe.PermissionError)
    file = formats.get_file(entity_name)
    if not file or file.kind != "file":
        frappe.throw("Not found", frappe.DoesNotExistError)
    direct = drive.can(entity_name, drive.READ)
    if file.state != "Active" and not direct:
        frappe.throw("Not found", frappe.DoesNotExistError)
    file.system = not direct
    return file


@frappe.whitelist(allow_guest=True)
def thumbnail(entity_name: str, album: str | None = None, large: int = 0):
    return _album_response(_thumbnail(entity_name, album, large), album)


def _album_response(response, album):
    if album and hasattr(response, "headers"):
        response.headers.set("Cache-Control", "private, no-store")
    return response


def _thumbnail(entity_name, album, large):
    file = _file(entity_name, album)
    if not formats.is_image(file) and not formats.is_video(file):
        return ""
    if int(large or 0) and formats.is_image(file) and (path := _large_thumbnail(file)):
        return _send(path, "image/webp")
    path = _own_thumbnail(file)
    if path is None:
        frappe.throw("No thumbnail", frappe.DoesNotExistError)
    return _send(path, "image/webp")


@frappe.whitelist(allow_guest=True)
def content(entity_name: str, album: str | None = None, download: int = 0, display: int = 0, motion: int = 0):
    return _album_response(_content(entity_name, album, download, display, motion), album)


def _content(entity_name, album, download, display, motion):
    file = _file(entity_name, album)
    view_only = bool(album) and not can_take(entity_name, album)
    if int(motion or 0):
        clip = formats.derived_path(file.name, ".motion.mp4")
        if not clip.exists():
            frappe.throw("Not found", frappe.DoesNotExistError)
        if view_only:
            clip = formats.derived_path(file.name, ".motion.shared.mp4")
            if not clip.exists():
                formats.enqueue_shared_video(file.name, motion=True)
                frappe.throw("This video is still being prepared. Try again in a minute.", frappe.DoesNotExistError)
        return _send(clip, "video/mp4")
    if int(download or 0):
        if not can_take(entity_name, album):
            frappe.throw("Downloads are turned off for this album.", frappe.PermissionError)
        return drive.stream(file.name, as_attachment=True, system=file.system)
    if view_only and formats.is_image(file):
        return _preview(file)
    if view_only and formats.is_video(file):
        if (clip := formats.derived_path(file.name, ".shared.mp4")).exists():
            return _send(clip, "video/mp4")
        formats.enqueue_shared_video(file.name)
        frappe.throw("This video is still being prepared. Try again in a minute.", frappe.DoesNotExistError)
    if int(display or 0):
        if formats.needs_display_image(file):
            return _send(formats.display_image(file), "image/jpeg")
        if int(display) == 1 and formats.needs_view_image(file):
            return _send(formats.view_image(file), "image/webp")
        if formats.is_video(file):
            if clip := formats.display_video(file.name):
                return _send(clip, "video/mp4")
            formats.enqueue_display_video(file.name)
    return _private(drive.stream(file.name, as_attachment=not _inline(file.mime), system=file.system))


def _inline(mimetype):
    mimetype = (mimetype or "").lower()
    return mimetype.startswith(("image/", "video/")) and "svg" not in mimetype


def _send(path, mimetype):
    return _private(
        send_file(str(path), mimetype=mimetype, conditional=True, max_age=3600, environ=frappe.request.environ)
    )


def _private(response):
    response.headers.set("Cache-Control", "private, max-age=3600")
    return response


def _large_thumbnail(file):
    target = formats.derived_path(file.name, ".thumb-large.webp")
    if not target.exists():
        try:
            with formats.source(file) as path:
                image = formats.open_image(path, file.title, LARGE_THUMBNAIL)
                image.thumbnail((LARGE_THUMBNAIL, LARGE_THUMBNAIL))
                formats.save_image(image.convert("RGB"), target, "WEBP", quality=80)
        except Exception:
            return None
    return target


def _own_thumbnail(file):
    target = formats.derived_path(file.name, ".thumb.webp")
    if not target.exists():
        failed = f"photos-thumbnail-failed::{file.name}"
        if frappe.cache.get_value(failed):
            return None
        try:
            with formats.source(file) as path:
                image = (
                    _first_frame(path)
                    if formats.is_video(file)
                    else formats.open_image(path, file.title, 512)
                )
                image.thumbnail((512, 512))
                formats.save_image(image.convert("RGB"), target, "WEBP", quality=80)
        except Exception:
            frappe.cache.set_value(failed, 1, expires_in_sec=60 * 60)
            frappe.log_error(f"Photos could not make a thumbnail for {file.name}")
            return None
    return target


def _first_frame(path):
    import av

    with av.open(str(path)) as container:
        frame = next(container.decode(video=0))
        rotation = getattr(frame, "rotation", 0) or 0
        image = frame.to_image()
    return image.rotate(rotation, expand=True) if rotation else image


def _preview(file, size=1600):
    target = formats.derived_path(file.name, ".preview.jpg")
    if not target.exists():
        with formats.source(file) as path, formats.open_image(path, file.title, size) as image:
            image.thumbnail((size, size))
            formats.save_image(image.convert("RGB"), target, "JPEG", quality=85)
    return _private(send_file(str(target), mimetype="image/jpeg", conditional=True, environ=frappe.request.environ))
