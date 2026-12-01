import frappe

from photos.utils.metadata import camera_name


def execute():
    for camera in frappe.get_all(
        "Photo Metadata", filters={"camera": ["is", "set"]}, pluck="camera", distinct=True
    ):
        if (name := camera_name(camera)) != camera:
            frappe.db.set_value("Photo Metadata", {"camera": camera}, "camera", name, update_modified=False)
