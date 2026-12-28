from urllib.parse import parse_qs, urlparse

import frappe
from frappe.apps import get_default_path

HOME_PAGE = "photos.utils.branding.home_page"
AUTHORIZE_PATH = "/api/method/frappe.integrations.oauth2.authorize"


def home_page(user: str) -> str | None:
    if get_default_path() == "/photos":
        return "photos"
    others = [method for method in frappe.get_hooks("get_website_user_home_page") if method != HOME_PAGE]
    if others:
        return frappe.get_attr(others[-1])(user)
    fixed = frappe.get_hooks("website_user_home_page")
    return fixed[-1] if fixed else None


def brand_login_page(context):
    if getattr(frappe.local, "path", None) != "login":
        return
    redirect_to = frappe.form_dict.get("redirect-to")
    ours = _for_photos(redirect_to) if redirect_to else get_default_path() == "/photos"
    if ours:
        return {
            "logo": "/assets/photos/images/login-logo.svg",
            "app_name": "Photos",
            "favicon": "/assets/photos/frontend/logo.svg",
            "title": frappe._("Sign in to Photos"),
            "web_include_css": [*(context.get("web_include_css") or []), "/assets/photos/css/login.css"],
        }


def _for_photos(url):
    parsed = urlparse(url)
    if parsed.path == "/photos" or parsed.path.startswith("/photos/"):
        return True
    if parsed.path != AUTHORIZE_PATH:
        return False
    client = (parse_qs(parsed.query).get("client_id") or [None])[0]
    return bool(client) and client == frappe.db.get_single_value("Photos Settings", "oauth_client")
