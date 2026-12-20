import os
import shutil
import tempfile
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path

import frappe
from suite import drive
from suite.drive import (
    EDIT,
    MANAGE,
    READ,
    UPLOAD,
    DriveError,
    DriveForbidden,
    DriveNotFound,
    DriveOverQuota,
)

NODE = "Drive Node"
FAVOURITE = "Drive Favourite"
GRANT = "Drive Grant"
LIBRARY_FOLDER = "Photos"
MEDIA_MIMES = ("image/%", "video/%")

__all__ = (
    "EDIT",
    "FAVOURITE",
    "GRANT",
    "LIBRARY_FOLDER",
    "MANAGE",
    "MEDIA_MIMES",
    "NODE",
    "READ",
    "UPLOAD",
    "DriveError",
    "DriveForbidden",
    "DriveNotFound",
    "DriveOverQuota",
)


def personal_root(user: str | None = None, create: bool = True) -> str | None:
    user = user or frappe.session.user
    root = drive.personal_root_for(user)
    if not root and create and user not in ("Guest", "Administrator"):
        root = drive.ensure_personal_root(user)
    return root


def storage_usage(user: str | None = None) -> dict:
    root = personal_root(user, create=False)
    usage = drive.get_storage_usage(root) if root else {}
    return {"used": usage.get("used_bytes", 0), "quota": usage.get("effective_quota", 0)}


def library_folder(user: str | None = None) -> str:
    user = user or frappe.session.user
    with as_user(user):
        return drive.ensure_folder(personal_root(user), LIBRARY_FOLDER)


def ensure_folder(parent: str, title: str) -> str:
    return drive.ensure_folder(parent, title)


def free_title(parent: str, title: str, exclude: str | None = None) -> str:
    def taken(candidate):
        filters = {"parent_node": parent, "state": "Active", "title": candidate}
        if exclude:
            filters["name"] = ["!=", exclude]
        return frappe.db.exists(NODE, filters)

    candidate, suffix = title, 2
    while taken(candidate):
        candidate, suffix = f"{title} ({suffix})", suffix + 1
    return candidate


def create_folder(parent: str, title: str) -> str:
    return _routes().node_create(parent_node=parent, title=free_title(parent, title), kind="folder")["name"]


def can(node: str | None, role: int = READ) -> bool:
    if not node:
        return False
    try:
        drive.check(node, role)
    except DriveError:
        return False
    return True


def require(node: str, role: int = READ) -> None:
    try:
        drive.check(node, role)
    except DriveNotFound:
        raise frappe.DoesNotExistError
    except DriveError:
        raise frappe.PermissionError


def owner_of(node: str) -> str | None:
    try:
        return drive.node_owner(node)
    except DriveNotFound:
        return None


def title_of(node: str) -> str | None:
    try:
        return drive.node_title(node)
    except DriveNotFound:
        return None


def is_media(mime: str | None) -> bool:
    return bool(mime) and (mime.startswith("image/") or mime.startswith("video/"))


@contextmanager
def as_user(user: str | None) -> Iterator[None]:
    previous = frappe.session.user
    if not user or user == previous:
        yield
        return
    saved = getattr(frappe.local, "role_permissions", {}), getattr(frappe.local, "user_perms", None)
    frappe.local.session.user = user
    frappe.local.role_permissions, frappe.local.user_perms = {}, None
    try:
        yield
    finally:
        frappe.local.session.user = previous
        frappe.local.role_permissions, frappe.local.user_perms = saved


def _reader(system: bool):
    return as_user("Administrator") if system else as_user(None)


def read_bytes(node: str, system: bool = False) -> bytes:
    with _reader(system):
        stream, _mime = drive.read_file(node)
    with stream:
        return stream.read()


@contextmanager
def local_copy(node: str, system: bool = False, suffix: str | None = None) -> Iterator[Path]:
    with _reader(system):
        stream, _mime = drive.read_file(node)
        title = drive.node_title(node) if suffix is None else None
    suffix = suffix if suffix is not None else Path(title or "").suffix
    handle, name = tempfile.mkstemp(suffix=suffix, prefix="photos-")
    try:
        with stream, os.fdopen(handle, "wb") as out:
            shutil.copyfileobj(stream, out, 1024 * 1024)
        yield Path(name)
    finally:
        Path(name).unlink(missing_ok=True)


def stream(node: str, as_attachment: bool = False, system: bool = False):
    with _reader(system):
        return drive.stream_file(node, as_attachment=as_attachment)


def store(parent: str, title: str, source: Path | str | bytes, content_modified=None, user: str | None = None) -> str:
    with as_user(user):
        if isinstance(source, bytes):
            import io

            return drive.store_file(parent, title, io.BytesIO(source), content_modified=content_modified)
        with open(source, "rb") as handle:
            return drive.store_file(parent, title, handle, content_modified=content_modified)


def _routes():
    from suite.drive.http import routes

    return routes


BATCH_SIZE = 200


def _chunked(call, nodes: list[str]) -> dict:
    result = {"ok": [], "failed": []}
    for start in range(0, len(nodes), BATCH_SIZE):
        answer = call(nodes[start : start + BATCH_SIZE])
        result["ok"] += answer["ok"]
        result["failed"] += answer["failed"]
    return result


def _batch(nodes: Iterable[str], patch: dict) -> dict:
    nodes = list(dict.fromkeys(node for node in nodes if node))
    return _chunked(lambda chunk: _routes().node_batch(nodes=chunk, patch=patch), nodes)


def trash(nodes: Iterable[str]) -> dict:
    return _batch(nodes, {"state": "Trashed"})


def restore(nodes: Iterable[str]) -> dict:
    return _batch(nodes, {"state": "Active"})


def rename(node: str, title: str) -> None:
    _routes().node_patch(node=node, title=title)


def purge(nodes: Iterable[str]) -> dict:
    nodes = list(dict.fromkeys(node for node in nodes if node))
    active = frappe.get_all(NODE, filters={"name": ["in", nodes or [""]], "state": "Active"}, pluck="name")
    if active:
        trash(active)
    return purge_trashed(nodes)


def purge_trashed(nodes: list[str]) -> dict:
    return _chunked(lambda chunk: _routes().node_batch_purge(nodes=chunk), nodes)


def set_favourite(node: str, value: bool) -> None:
    routes = _routes()
    if value:
        routes.node_put_favourite(node=node)
    else:
        routes.node_delete_favourite(node=node)


def grant(node: str, principal: str, role: int, **options) -> dict:
    return _routes().node_put_grant(node=node, principal=principal, role=role, **options)


def revoke(node: str, principal: str) -> None:
    _routes().node_delete_grant(node=node, principal=principal)


def grants(node: str) -> list[dict]:
    return frappe.get_all(GRANT, filters={"node": node}, fields=["name", "principal", "role", "expires_on"])


def content_url(node: str, download: bool = False) -> str:
    return f"/api/suite/drive/nodes/{node}/content" + ("?download=1" if download else "")
