import json
import re
from collections import Counter
from urllib.parse import urlencode

import frappe
from werkzeug.exceptions import HTTPException
from werkzeug.wrappers import Response

import photos

APP_ORIGINS = ("capacitor://localhost", "https://localhost")
APP_HEADER = "X-Photos-App"
REDIRECT_URI = "io.frappe.photos://oauth"
MIN_APP_VERSION = "0.1.0"
SETTINGS = "Photos Settings"


def app_association():
    request = getattr(frappe.local, "request", None)
    if not request or request.method not in ("GET", "HEAD"):
        return
    if request.path == "/.well-known/assetlinks.json":
        fingerprint = frappe.conf.photos_android_cert_sha256
        if fingerprint is None and frappe.local.site == "photos.m.frappe.cloud":
            fingerprint = "67d54abaa3f01032e6f608f56b9a0c139a81c1f2c2fd4f7bdcd3e0284a0a8909"
        digest = (fingerprint or "").replace(":", "").upper()
        if not re.fullmatch("[0-9A-F]{64}", digest):
            return
        data = [
            {
                "relation": ["delegate_permission/common.get_login_creds"],
                "target": {
                    "namespace": "android_app",
                    "package_name": "io.frappe.photos",
                    "sha256_cert_fingerprints": [":".join(re.findall("..", digest))],
                },
            }
        ]
    elif request.path == "/.well-known/apple-app-site-association":
        prefix = frappe.conf.photos_apple_app_id_prefix
        if not prefix or not re.fullmatch("[A-Z0-9]{10}", prefix):
            return
        data = {"webcredentials": {"apps": [f"{prefix}.io.frappe.photos"]}}
    else:
        return
    raise HTTPException(response=Response(json.dumps(data), mimetype="application/json"))


def set_cors():
    request = getattr(frappe.local, "request", None)
    origin = request.headers.get("Origin") if request else None
    if not origin:
        return
    allowed = set(APP_ORIGINS)
    if frappe.conf.developer_mode:
        allowed.add("http://localhost")
    if origin in allowed and _from_app(request):
        frappe.local.allow_cors = origin


def _from_app(request):
    if request.method == "OPTIONS":
        asked = request.headers.get("Access-Control-Request-Headers") or ""
        return APP_HEADER.lower() in [header.strip().lower() for header in asked.split(",")]
    return bool(request.headers.get(APP_HEADER))


def drop_cookies(response=None, request=None):
    scheme = (frappe.get_request_header("Authorization") or "").partition(" ")[0]
    manager = getattr(frappe.local, "cookie_manager", None)
    if manager and scheme.lower() == "bearer":
        manager.cookies.clear()
        manager.to_delete.clear()


def from_app():
    return bool(app_token())


def app_token():
    from frappe.integrations.doctype.oauth_bearer_token.oauth_bearer_token import get_oauth_token_hash

    scheme, _, token = (frappe.get_request_header("Authorization") or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    row = frappe.db.get_value(
        "OAuth Bearer Token",
        {"access_token": get_oauth_token_hash(token.strip()), "status": "Active"},
        ["name", "client", "user", "expiration_time"],
        as_dict=True,
    )
    if (
        row
        and row.user == frappe.session.user
        and row.client == frappe.db.get_single_value(SETTINGS, "oauth_client")
        and row.expiration_time
        and row.expiration_time > frappe.utils.now_datetime()
    ):
        return row.name


def token_family(name):
    return name.partition("-")[0]


def next_token_name(name):
    return f"{token_family(name)}-{frappe.generate_hash(length=10)}"


def keep_token_family(doc, method=None):
    from frappe.integrations.doctype.oauth_bearer_token.oauth_bearer_token import get_oauth_token_hash

    request = getattr(frappe.local, "request", None)
    refresh_token = request.form.get("refresh_token") if request else None
    if not refresh_token or doc.client != frappe.db.get_single_value(SETTINGS, "oauth_client"):
        return
    previous = frappe.db.get_value(
        "OAuth Bearer Token", {"refresh_token": get_oauth_token_hash(refresh_token), "client": doc.client}
    )
    if not previous:
        return
    if frappe.db.get_value("OAuth Bearer Token", previous, "status", for_update=True) != "Active":
        raise frappe.AuthenticationError
    doc.name = next_token_name(previous)


def active_tokens(user):
    filters = {"client": frappe.db.get_single_value(SETTINGS, "oauth_client"), "user": user, "status": "Active"}
    return Counter(token_family(name) for name in frappe.get_all("OAuth Bearer Token", filters=filters, pluck="name"))


def revoke_family(user, family):
    filters = {"name": ["like", family + "%"], "user": user, "status": "Active"}
    frappe.db.set_value("OAuth Bearer Token", filters, "status", "Revoked")


def _other_phones():
    token = app_token()
    return [family for family in active_tokens(frappe.session.user) if not token or family != token_family(token)]


@frappe.whitelist()
def signed_in_phones():
    return len(_other_phones())


@frappe.whitelist(methods=["POST"])
def sign_out_phones():
    for family in _other_phones():
        revoke_family(frappe.session.user, family)
    return True


@frappe.whitelist(allow_guest=True)
def get_client_id():
    return {
        "client_id": _usable_client(frappe.db.get_single_value(SETTINGS, "oauth_client")),
        "app_name": _app_name(),
        "sitename": frappe.local.site,
        "photos_version": photos.__version__.split(".")[0],
        "min_app_version": MIN_APP_VERSION,
        "choose_account": 1,
    }


AUTHORIZE_PATH = "/api/method/frappe.integrations.oauth2.authorize?"


@frappe.whitelist(allow_guest=True, methods=["GET"])
def choose_account(query: str = ""):
    continue_url = AUTHORIZE_PATH + query
    if frappe.session.user == "Guest":
        return _redirect("/login?" + urlencode({"redirect-to": continue_url}))
    from frappe.utils import escape_html

    user = frappe.db.get_value("User", frappe.session.user, "full_name") or frappe.session.user
    html = frappe.render_template(
        "photos/templates/includes/choose_account.html",
        {
            "app_name": escape_html(_app_name()),
            "user": escape_html(user),
            "email": escape_html(frappe.session.user) if user != frappe.session.user else "",
            "continue_url": escape_html(continue_url),
            "query": escape_html(query),
            "csrf_token": frappe.sessions.get_csrf_token(),
        },
    )
    frappe.respond_as_web_page(frappe._("Choose an account"), html, primary_action=None)


@frappe.whitelist(allow_guest=True, methods=["POST"])
def use_another_account(query: str = ""):
    if frappe.session.user != "Guest":
        frappe.local.login_manager.logout()
        frappe.db.commit()
    _redirect("/login?" + urlencode({"redirect-to": AUTHORIZE_PATH + query}))


def _redirect(location):
    frappe.local.response["type"] = "redirect"
    frappe.local.response["location"] = location


@frappe.whitelist()
def boot():
    if frappe.session.user == "Guest":
        raise frappe.PermissionError
    user = frappe.get_cached_doc("User", frappe.session.user)
    token = app_token()
    return {
        "user": user.name,
        "full_name": user.full_name,
        "user_image": user.user_image,
        "roles": frappe.get_roles(),
        "sitename": frappe.local.site,
        "photos_version": photos.__version__.split(".")[0],
        "socketio_port": frappe.conf.get("socketio_port") or 9000,
        "csrf_token": frappe.sessions.get_csrf_token(),
        "backup_linked": bool(token and active_tokens(user.name)[token_family(token)] > 1),
    }


@frappe.whitelist()
def app_update():
    settings = frappe.get_cached_doc("Photos Settings")
    if not settings.android_app or not settings.android_version_code:
        return None
    return {
        "version_code": settings.android_version_code,
        "version_name": settings.android_version_name,
        "url": f"{frappe.utils.get_url(settings.android_app)}?v={settings.android_version_code}",
    }


def _app_name():
    name = frappe.get_website_settings("app_name") or frappe.get_system_settings("app_name")
    return name if name and name != "Frappe" else "Photos"


APP_ROLES = ("Suite User", "Desk User")


def ensure_oauth_client():
    name = frappe.db.get_single_value(SETTINGS, "oauth_client")
    client = frappe.get_doc("OAuth Client", name) if name and frappe.db.exists("OAuth Client", name) else None
    if client and _usable_client(client.name):
        missing = _missing_roles(client)
        if missing or client.skip_authorization:
            for role in missing:
                client.append("allowed_roles", {"role": role})
            client.skip_authorization = 0
            client.save(ignore_permissions=True)
        return
    client = client or frappe.new_doc("OAuth Client")
    client.app_name = "Photos Mobile"
    client.scopes = "all openid"
    client.redirect_uris = REDIRECT_URI
    client.default_redirect_uri = REDIRECT_URI
    client.grant_type = "Authorization Code"
    client.response_type = "Code"
    client.skip_authorization = 0
    if frappe.get_meta("OAuth Client").has_field("token_endpoint_auth_method"):
        client.token_endpoint_auth_method = "None"
    for role in _missing_roles(client):
        client.append("allowed_roles", {"role": role})
    client.save(ignore_permissions=True)
    frappe.db.set_single_value(SETTINGS, "oauth_client", client.name)


def _usable_client(name):
    if not name:
        return None
    client = frappe.db.get_value("OAuth Client", name, ["redirect_uris"], as_dict=True)
    if not client or REDIRECT_URI not in (client.redirect_uris or "").split():
        return None
    return name


def _missing_roles(client):
    if not client.meta.has_field("allowed_roles"):
        return []
    present = {row.role for row in client.allowed_roles}
    return [role for role in APP_ROLES if role not in present]
