from contextlib import ExitStack, contextmanager, nullcontext
from fractions import Fraction
from pathlib import Path, PurePosixPath

import frappe
from frappe.auth import SAFE_HTTP_METHODS

from photos import drive

RAW = {"cr2", "cr3", "nef", "arw", "dng", "raf", "orf", "rw2", "pef", "srw"}
BROWSER_IMAGES = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp"}
BROWSER_VIDEO_CODECS = {"h264", "vp8", "vp9", "av1"}
DISPLAY_SIZE = 2560
VIEW_MIN_BYTES = 1_500_000
VIEW_IMAGES = {"image/jpeg", "image/png", "image/webp", "image/avif", "image/bmp"}
VIDEO_HEIGHT = 1080
FIELDS = [
    "name",
    "title",
    "kind",
    "mime",
    "size",
    "owner",
    "state",
    "parent_node",
    "content_modified",
    "creation",
]
PLAIN_VIDEO_TTL = 30 * 24 * 60 * 60


def register():
    try:
        from pillow_heif import register_heif_opener
    except ImportError:
        return
    register_heif_opener()


def extension(file_name):
    return PurePosixPath(file_name or "").suffix.lower().lstrip(".")


def is_raw(file_name):
    return extension(file_name) in RAW


def get_file(name):
    return frappe.db.get_value(drive.NODE, name, FIELDS, as_dict=True) if name else None


def is_image(file):
    return (file.mime or "").startswith("image/") or is_raw(file.title)


def is_video(file):
    return (file.mime or "").startswith("video/")


@contextmanager
def source(file, system=None, missing_ok=False):
    system = file.get("system") if system is None else system
    with ExitStack() as stack:
        try:
            path = stack.enter_context(
                drive.local_copy(
                    file.name, system=bool(system), suffix=PurePosixPath(file.title or "").suffix
                )
            )
        except drive.DriveError:
            if not missing_ok:
                raise
            path = None
        yield path


def derived_path(name, suffix):
    folder = Path(frappe.get_site_path("private", "photos-derived"))
    folder.mkdir(parents=True, exist_ok=True)
    return folder / f"{name}{suffix}"


def save_image(image, target, *args, **kwargs):
    partial = target.with_name(f"{target.name}.{frappe.generate_hash(length=8)}.part")
    image.save(partial, *args, **kwargs)
    partial.replace(target)


ORIENTATION = 0x0112


def upright(image):
    from PIL import Image, ImageOps

    try:
        return ImageOps.exif_transpose(image)
    except Exception:
        method = {
            2: Image.Transpose.FLIP_LEFT_RIGHT,
            3: Image.Transpose.ROTATE_180,
            4: Image.Transpose.FLIP_TOP_BOTTOM,
            5: Image.Transpose.TRANSPOSE,
            6: Image.Transpose.ROTATE_270,
            7: Image.Transpose.TRANSVERSE,
            8: Image.Transpose.ROTATE_90,
        }.get(image.getexif().get(ORIENTATION))
        return image.transpose(method) if method else image


MAX_PIXELS = 120_000_000


def open_image(path, file_name=None, size=None):
    from PIL import Image, ImageOps

    if is_raw(file_name or str(path)):
        return _open_raw(path)
    image = Image.open(path)
    if size:
        image.draft("RGB", (size, size))
    if image.width * image.height > MAX_PIXELS:
        image.close()
        raise ValueError("This image is too large to preview.")
    return upright(image)


def _open_raw(path):
    from io import BytesIO

    import rawpy
    from PIL import Image, ImageOps

    with rawpy.imread(str(path)) as raw:
        try:
            thumb = raw.extract_thumb()
        except rawpy.LibRawNoThumbnailError, rawpy.LibRawUnsupportedThumbnailError:
            thumb = None
        if thumb is not None and thumb.format == rawpy.ThumbFormat.JPEG:
            return upright(Image.open(BytesIO(thumb.data)))
        return Image.fromarray(raw.postprocess(half_size=True, use_camera_wb=True))


def needs_display_image(file):
    return is_raw(file.title) or ((file.mime or "").startswith("image/") and file.mime not in BROWSER_IMAGES)


def display_image(file):
    target = derived_path(file.name, ".jpg")
    if not target.exists():
        with source(file) as path:
            image = open_image(path, file.title, DISPLAY_SIZE)
            image.thumbnail((DISPLAY_SIZE, DISPLAY_SIZE))
            save_image(image.convert("RGB"), target, "JPEG", quality=88)
    return target


def needs_view_image(file):
    return file.mime in VIEW_IMAGES and (file.size or 0) > VIEW_MIN_BYTES


def view_image(file, path=None):
    from PIL import Image, ImageOps

    target = derived_path(file.name, ".view.webp")
    if not target.exists():
        with nullcontext(path) if path else source(file) as path, Image.open(path) as image:
            image.draft("RGB", (DISPLAY_SIZE, DISPLAY_SIZE))
            image = upright(image)
            image.thumbnail((DISPLAY_SIZE, DISPLAY_SIZE))
            image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
            save_image(image, target, "WEBP", quality=85, method=4)
    return target


def video_codec(path):
    import av

    with av.open(str(path)) as container:
        stream = next((s for s in container.streams if s.type == "video"), None)
        return stream.codec_context.name if stream else None


def needs_display_video(path):
    try:
        return video_codec(path) not in BROWSER_VIDEO_CODECS
    except Exception:
        return False


def display_video(name):
    target = derived_path(name, ".mp4")
    return target if target.exists() else None


def _plain_video_key(name):
    return f"photos-plain-video::{name}"


def mark_plain_video(name):
    frappe.cache.set_value(_plain_video_key(name), 1, expires_in_sec=PLAIN_VIDEO_TTL)


def enqueue_display_video(name):
    tried = f"photos-display-video-tried::{name}"
    viewing = bool(frappe.request and frappe.request.method in SAFE_HTTP_METHODS)
    if frappe.cache.get_value(_plain_video_key(name)) or (viewing and frappe.cache.get_value(tried)):
        return
    if viewing:
        frappe.cache.set_value(tried, 1, expires_in_sec=60 * 60)
    from_album = frappe.flags.photos_album_upload or (
        frappe.db.get_value("Photo Metadata", name, "source") or ""
    ).startswith("album:")
    try:
        frappe.enqueue(
            "photos.utils.formats.build_display_video",
            name=name,
            queue="long",
            timeout=10 * 60 if from_album else 60 * 60,
            deduplicate=True,
            job_id=f"photo-display-video::{name}",
            enqueue_after_commit=not viewing,
        )
    except frappe.QueueOverloaded:
        pass


def build_display_video(name):
    file = get_file(name)
    if not file or display_video(name):
        return
    with source(file, system=True) as path:
        if not needs_display_video(path):
            mark_plain_video(name)
            return
        target = derived_path(name, ".mp4")
        partial = target.with_suffix(".part.mp4")
        transcode(path, partial, max_height=VIDEO_HEIGHT)
    partial.rename(target)


def shared_video(source_file, name, suffix):
    target = derived_path(name, suffix)
    if not target.exists():
        partial = target.with_suffix(".part.mp4")
        transcode(source_file, partial, max_height=VIDEO_HEIGHT)
        partial.rename(target)
    return target


def enqueue_shared_video(name, motion=False):
    try:
        frappe.enqueue(
            "photos.utils.formats.build_shared_video",
            name=name,
            motion=motion,
            queue="long",
            timeout=5 * 60 if motion else 60 * 60,
            deduplicate=True,
            job_id=f"photo-shared-video::{name}::{int(motion)}",
            enqueue_after_commit=False,
        )
    except frappe.QueueOverloaded:
        pass


def build_shared_video(name, motion=False):
    file = get_file(name)
    if file and motion:
        shared_video(derived_path(name, ".motion.mp4"), name, ".motion.shared.mp4")
    elif file:
        with source(file, system=True) as path:
            shared_video(path, name, ".shared.mp4")


def transcode(source_file, target_file, start=None, end=None, max_height=None, mute=False, ranges=None):
    import av

    if ranges:
        start, end = ranges[0][0], ranges[-1][1]

    with av.open(str(source_file)) as source, av.open(str(target_file), "w") as output:
        video = source.streams.video[0]
        audio = None if mute else next(iter(source.streams.audio), None)
        rotation = _rotation(source, video)
        source_height = video.codec_context.height or VIDEO_HEIGHT
        height = min(max_height or source_height, source_height) // 2 * 2
        width = round((video.codec_context.width or 1920) * height / source_height / 2) * 2
        rate = video.average_rate or 30
        encoder = output.add_stream("libx264", rate=rate)
        encoder.width, encoder.height = (height, width) if rotation in (90, 270) else (width, height)
        encoder.pix_fmt = "yuv420p"
        encoder.options = {"crf": "23", "preset": "veryfast", "movflags": "+faststart"}
        sound = output.add_stream("aac", rate=audio.codec_context.sample_rate or 44100) if audio else None
        if start:
            source.seek(int(start / video.time_base), stream=video, backward=True)
        streams = [video] + ([audio] if audio else [])
        count = 0
        for packet in source.demux(streams):
            for frame in packet.decode():
                seconds = float(frame.time) if frame.time is not None else None
                if seconds is not None and start and seconds < start:
                    continue
                if seconds is not None and end is not None and seconds > end:
                    continue
                if seconds is not None and ranges and not any(a <= seconds <= b for a, b in ranges):
                    continue
                if packet.stream is video:
                    frame = frame.reformat(width=width, height=height, format="yuv420p")
                    if rotation:
                        frame = _rotate(frame, rotation)
                    frame.pts = count
                    frame.time_base = Fraction(1, 1) / rate
                    count += 1
                    output.mux(encoder.encode(frame))
                elif sound:
                    frame.pts = None
                    output.mux(sound.encode(frame))
        output.mux(encoder.encode())
        if sound:
            output.mux(sound.encode())


def _rotation(source, stream):
    frame = next(source.decode(stream), None)
    source.seek(0)
    return -frame.rotation % 360 if frame else 0


def _rotate(frame, rotation):
    import av
    import numpy as np

    array = np.rot90(frame.to_ndarray(format="rgb24"), k=-rotation // 90)
    return av.VideoFrame.from_ndarray(np.ascontiguousarray(array), format="rgb24").reformat(format="yuv420p")


def motion_offset(data):
    if b"MotionPhoto" not in data and b"MicroVideo" not in data:
        return None
    marker = max(data.rfind(b"ftypmp4"), data.rfind(b"ftypisom"), data.rfind(b"ftypmp42"))
    return marker - 4 if marker >= 4 else None


def extract_motion_clip(file, path):
    if extension(file.title) not in ("jpg", "jpeg") or not path.exists():
        return False
    data = path.read_bytes()
    offset = motion_offset(data)
    if offset is None:
        return False
    derived_path(file.name, ".motion.mp4").write_bytes(data[offset:])
    return True


def video_frame(source_file, at):
    import av

    with av.open(str(source_file)) as source:
        video = source.streams.video[0]
        rotation = _rotation(source, video)
        source.seek(int(max(0.0, at) / video.time_base), stream=video, backward=True)
        chosen = None
        for frame in source.decode(video):
            chosen = frame
            if frame.time is not None and frame.time >= at:
                break
        if chosen is None:
            return None
        if rotation:
            chosen = _rotate(chosen, rotation)
        return chosen.to_image()
