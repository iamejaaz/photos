import json

import frappe
from frappe.rate_limiter import rate_limit
from frappe.utils import now_datetime, time_diff_in_seconds
from frappe.utils.background_jobs import is_job_enqueued

from photos import drive
from photos.utils import names
from photos.utils.permissions import can_access

IMPORT = "Photo Import"
MAX_FILES = 100
JOBS = {"Reading": "photos.utils.takeout.read_export", "Importing": "photos.utils.takeout.run_import"}
STALE_AFTER = 5 * 60
STUCK_AFTER = 60 * 60


@frappe.whitelist(methods=["POST"])
@rate_limit(limit=10, seconds=60 * 60, user_based=True)
def create_import(files: list[str] | str):
    files = list(dict.fromkeys(names(files)))
    if not files or len(files) > MAX_FILES:
        frappe.throw("Pick up to {0} .zip files from Google Takeout.".format(MAX_FILES))
    for name in files:
        file = frappe.db.get_value(drive.NODE, name, ["root", "title"], as_dict=True)
        root = drive.personal_root(create=False)
        if not file or not root or file.root != root or not can_access(name, "write"):
            frappe.throw("You can only import your own uploads.", frappe.PermissionError)
        if not file.title.lower().endswith(".zip"):
            frappe.throw("Pick the .zip files from Google Takeout.")
    doc = frappe.get_doc({"doctype": IMPORT, "status": "Reading", "files": json.dumps(files)}).insert(
        ignore_permissions=True
    )
    _enqueue(JOBS["Reading"], doc.name)
    return get_import(doc.name)


@frappe.whitelist()
def get_import(name: str | None = None):
    if not name:
        name = frappe.db.get_value(IMPORT, {"owner": frappe.session.user}, "name", order_by="creation desc")
        if not name:
            return None
    doc = _own(name)
    if _stopped(doc):
        doc = frappe.get_doc(IMPORT, name, for_update=True)
        if doc.status in JOBS:
            doc.db_set({"status": "Failed", "error": "The import stopped before it finished. Please start again."})
    return {
        "name": doc.name,
        "status": doc.status,
        "summary": json.loads(doc.summary) if doc.status == "Ready" and doc.summary else None,
        "done": doc.done,
        "total": doc.total,
        "result": json.loads(doc.result) if doc.result else None,
        "error": doc.error,
    }


@frappe.whitelist(methods=["POST"])
def start_import(name: str, options: dict | str):
    doc = _own(name)
    if doc.status != "Ready":
        frappe.throw("This import has already started.")
    options = json.loads(options) if isinstance(options, str) else options
    doc.update({"status": "Importing", "options": json.dumps(options), "done": 0, "total": 0})
    doc.save(ignore_permissions=True)
    _enqueue(JOBS["Importing"], doc.name, timeout=12 * 60 * 60)
    return get_import(doc.name)


@frappe.whitelist(methods=["POST"])
def cancel_import(name: str):
    doc = _own(name)
    if doc.status not in ("Ready", "Failed", "Done"):
        frappe.throw("This import is already running.")
    if doc.status != "Done" or json.loads(doc.result or "{}").get("failed"):
        files = json.loads(doc.files)
        drive.trash(frappe.get_all(drive.NODE, {"name": ["in", files], "state": "Active"}, pluck="name"))
    frappe.delete_doc(IMPORT, doc.name, ignore_permissions=True)


def _own(name):
    doc = frappe.get_doc(IMPORT, name)
    if doc.owner != frappe.session.user:
        frappe.throw("Not your import.", frappe.PermissionError)
    return doc


def _stopped(doc):
    if doc.status not in JOBS:
        return False
    idle = time_diff_in_seconds(now_datetime(), doc.modified)
    if doc.status == "Importing" and 0 < doc.done < doc.total and idle > STUCK_AFTER:
        return True
    return idle > STALE_AFTER and not is_job_enqueued(_job_id(JOBS[doc.status], doc.name))


def _job_id(method, name):
    return f"{method}::{name}"


def _enqueue(method, name, timeout=60 * 60):
    frappe.enqueue(
        method,
        queue="long",
        timeout=timeout,
        job_id=_job_id(method, name),
        deduplicate=True,
        enqueue_after_commit=True,
        name=name,
    )
