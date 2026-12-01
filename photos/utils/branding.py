from urllib.parse import urlparse

import frappe


def brand_login_page(context):
    if getattr(frappe.local, "path", None) != "login":
        return
    path = urlparse(frappe.form_dict.get("redirect-to") or "").path
    if path == "/photos" or path.startswith("/photos/"):
        return {"logo": "/assets/photos/images/login-logo.svg", "app_name": "Photos"}
