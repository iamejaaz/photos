import frappe
from frappe.utils.password import remove_encrypted_password

from photos.api import google


def execute():
    for user in frappe.get_all(
        "Personal Data Deletion Request", filters={"status": "Deleted"}, pluck="name"
    ):
        remove_encrypted_password("User", user, google.TOKEN_FIELD)
        frappe.defaults.clear_user_default(google.ACCOUNT, user)
