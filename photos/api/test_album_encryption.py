import frappe
from frappe.tests import IntegrationTestCase
from suite.drive._core.nodes import create_empty_file
from suite.drive.framework import principals_for
from suite.tests.utils import ensure_user

from photos import drive
from photos.api import albums, hidden


class TestAlbumEncryption(IntegrationTestCase):
    def test_album_picker_and_writes_exclude_ciphertext(self):
        owner = f"fixture-{frappe.generate_hash(length=12).lower()}@example.com"
        ensure_user(owner)
        self.addCleanup(frappe.set_user, frappe.session.user)
        frappe.set_user(owner)
        folder = drive.library_folder()
        legacy = create_empty_file(principals_for(owner), folder, "ordinary.jpg")
        frappe.db.set_value(drive.NODE, legacy, "mime", "image/jpeg")
        album = albums.create_album("Fixture")
        self.assertTrue(albums.get_album(album).allow_plaintext_upload)
        for op in ("write", "selfie"):
            self.assertEqual(albums.album_upload_access(album, op)["user"], owner)
        with self.assertRaises(frappe.PermissionError):
            albums.album_upload_access(album, "unknown")
        frappe.get_doc({"doctype": "Photo Vault", "user": owner, "envelope": "{}"}).insert(
            ignore_permissions=True
        )
        packet = b"PHE2" + (152).to_bytes(4, "big") + b"a" * 152 + b"content"
        encrypted = drive.store(folder, "a" * 64 + ".penc", packet)
        self.assertFalse(albums.get_album(album).allow_plaintext_upload)
        for op in ("write", "selfie"):
            with self.assertRaises(frappe.PermissionError):
                albums.album_upload_access(album, op)
        self.assertEqual([row.name for row in albums.album_candidates()["rows"]], [legacy])
        with self.assertRaises(frappe.PermissionError):
            albums.add_to_album(album, [legacy, encrypted])
        other = create_empty_file(principals_for(owner), folder, "notes.penc")
        frappe.db.set_value(drive.NODE, other, "mime", "application/octet-stream")
        with self.assertRaises(frappe.PermissionError):
            albums.add_to_album(album, [legacy, other])
        hidden.set_hidden([legacy])
        with self.assertRaises(frappe.PermissionError):
            albums.add_to_album(album, [legacy])
        hidden.set_hidden([legacy], False)
        self.assertFalse(frappe.db.exists("Photo Album Item", {"album": album}))
        self.assertEqual(albums.add_to_album(album, [legacy]), 1)
        self.assertEqual(albums.album_files(album), [legacy])
