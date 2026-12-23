# Copyright (c) 2026, Frappe Technologies Pvt. Ltd. and contributors
# For license information, please see license.txt

import frappe
from frappe.model.document import Document


class PhotosSettings(Document):
    def validate(self):
        from photos.smart import assets
        from photos.smart.settings import FEATURES

        before = self.get_doc_before_save()
        on = {feature for feature in FEATURES if self.get(feature) and not (before and before.get(feature))}
        self.flags.turned_on = bool(on)
        if "smart_search" in on and not assets.onnx_installed():
            frappe.throw(
                "Search by description needs onnxruntime and tokenizers on the server: bench pip install onnxruntime tokenizers"
            )
        if on & {"people", "things", "text"} and not assets.opencv_installed():
            frappe.throw(
                "People, things and text need OpenCV on the server: bench pip install opencv-python-headless"
            )
        if self.flags.turned_on:
            self.setup_status = "Downloading"
            self.setup_error = None

    def on_update(self):
        if not self.flags.turned_on:
            return
        frappe.enqueue(
            "photos.smart.settings.prepare",
            queue="long",
            timeout=3 * 60 * 60,
            job_id="photos-setup",
            deduplicate=True,
            enqueue_after_commit=True,
            user=frappe.session.user,
        )
