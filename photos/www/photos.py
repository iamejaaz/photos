import frappe
from frappe import _
from frappe.utils import get_url
from suite.www.suite import get_context as get_suite_context

from photos.api.albums import link_preview

no_cache = 1


def get_context(context):
    get_suite_context(context)
    context.title = "Photos"
    context.og = {
        "title": "Photos",
        "description": _("Your photos and videos, backed up and easy to share."),
        "image": get_url("/assets/photos/frontend/pwa/apple-icon-180.png"),
    } | (link_preview(frappe.request.path) or {})
    return context
