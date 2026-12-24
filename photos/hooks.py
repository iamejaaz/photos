app_name = "photos"
app_title = "Photos"
app_publisher = "Ejaaz"
app_description = "Google Photos style library for Frappe, built on Frappe Drive"
app_email = "ejaaz@frappe.io"
app_license = "agpl-3.0"

required_apps = ["suite"]

get_website_user_home_page = "photos.utils.branding.home_page"

add_to_apps_screen = [
    {
        "name": "photos",
        "logo": "/assets/photos/frontend/logo.svg",
        "title": "Photos",
        "route": "/photos",
    },
]

website_route_rules = [
    {"from_route": "/photos/<path:app_path>", "to_route": "photos"},
]

update_website_context = "photos.utils.branding.brand_login_page"

doc_events = {
    "Drive Node": {
        "after_insert": ["photos.api.vault.register_upload", "photos.utils.metadata.enqueue_extract"],
    },
    "OAuth Bearer Token": {
        "autoname": "photos.api.native.keep_token_family",
    },
    "Personal Data Deletion Request": {
        "on_change": "photos.api.account.after_account_deletion",
    },
}

auth_hooks = ["photos.api.vault.guard_upload"]

before_request = [
    "photos.api.native.app_association",
    "photos.api.native.set_cors",
    "photos.utils.permissions.block_impersonation",
    "photos.photos.doctype.photo_album.photo_album.open_album_node",
]

after_request = ["photos.api.native.drop_cookies"]

scheduler_events = {
    "cron": {"*/10 * * * *": ["photos.api.signups.notify_failed_emails"]},
    "hourly": ["photos.utils.cleanup.sweep_missing"],
    "hourly_long": ["photos.patches.encrypt_library.run"],
    "daily_long": ["photos.smart.faces.regroup_recent"],
}
after_install = ["photos.api.native.ensure_oauth_client", "photos.utils.managers.ensure_role"]
before_uninstall = "photos.uninstall.before_uninstall"
after_migrate = [
    "photos.api.native.ensure_oauth_client",
    "photos.smart.settings.ensure_models",
    "photos.utils.managers.ensure_role",
]

has_permission = {
    "Photo Album": "photos.api.albums.album_has_permission",
    "Photo Album Item": "photos.api.albums.album_row_has_permission",
    "Photo Album Activity": "photos.api.albums.album_row_has_permission",
}

permission_query_conditions = {
    doctype: "photos.utils.privacy.private_rows_condition"
    for doctype in (
        "Photo Metadata",
        "Photo Person",
        "Photo Face",
        "Photo Import",
        "Photo Archive",
        "Photo Hidden",
    )
} | {
    doctype: "photos.api.albums.album_rows_condition"
    for doctype in ("Photo Album", "Photo Album Item", "Photo Album Activity")
}

export_python_type_annotations = True
require_type_annotated_api_methods = True

streaming_request_paths = ["/api/v2/method/suite.drive.http.routes.upload_chunk"]
