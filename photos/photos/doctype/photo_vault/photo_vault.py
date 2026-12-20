from frappe.model.document import Document

from photos.utils.privacy import PrivateRow


class PhotoVault(PrivateRow, Document):
    owner_field = "user"
