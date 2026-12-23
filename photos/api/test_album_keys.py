import base64
from types import SimpleNamespace
from unittest.mock import patch

import frappe
from frappe.tests import IntegrationTestCase
from suite.tests.utils import ensure_user

from photos import drive
from photos.api import album_keys as keys
from photos.api import albums, hidden, vault
from photos.api import test_encrypted_library as library


def packet(length, byte=1):
    return base64.b64encode(bytes([byte]) * length).decode()


class TestAlbumKeys(IntegrationTestCase):
    def setUp(self):
        super().setUp()
        self.addCleanup(frappe.set_user, frappe.session.user)
        self.friend = f"friend-{frappe.generate_hash(length=12).lower()}@example.com"
        self.owner = self.friend
        ensure_user(self.friend)
        frappe.set_user(self.friend)
        library.TestEncryptedLibrary.enroll(self)
        keys.register(packet(32), packet(72))
        self.owner = f"owner-{frappe.generate_hash(length=12).lower()}@example.com"
        ensure_user(self.owner)
        frappe.set_user(self.owner)
        library.TestEncryptedLibrary.enroll(self)
        self.folder = drive.library_folder()
        self.file = library.TestEncryptedLibrary.node(self, "a" * 64 + ".penc", vault.BINARY)
        self.items = {self.file: packet(72)}
        self.epoch = "a" * 32
        self.album = keys.create(packet(50), self.items, self.epoch)

    def test_automatic_album_checks_visibility_and_revision(self):
        from photos.api import people_albums as people

        candidate = library.TestEncryptedLibrary.node(self, "b" * 64 + ".penc", vault.BINARY)
        frappe.db.set_value("Photo Album", self.album, "people_rule", packet(96))
        with patch.object(people.settings, "enabled", return_value=True):
            with drive.as_user(self.friend):
                self.assertFalse(people.pending()["rules"])
            batch = people.pending()
            blob = next(row.blob for row in batch["files"] if row.name == candidate)
            matches = {self.album: packet(72)}
            self.assertRaises(frappe.PermissionError, people.complete, candidate, blob, matches, "stale")
            hidden.set_hidden([candidate])
            self.assertFalse(people.complete(candidate, blob, matches, batch["revision"]))
            hidden.set_hidden([candidate], False)
            self.assertTrue(people.complete(candidate, blob, matches, batch["revision"]))
            self.assertFalse(people.complete(candidate, blob, matches, batch["revision"]))
            self.assertIn(candidate, keys.owner_state(self.album)["items"])

    def test_direct_grant_and_rotation(self):
        self.assertEqual(keys.lookup(self.friend), packet(32))
        self.assertRaises(frappe.PermissionError, albums.rename_album, self.album, "plaintext")
        keys.rename(self.album, self.epoch, packet(55))
        self.assertEqual(albums.get_album(self.album).key_title, packet(55))
        keys.share(self.album, self.epoch, self.friend, packet(80))
        self.assertEqual(keys.owner_state(self.album)["recipients"], {self.friend: packet(80)})
        summary = albums.albums()[0]
        self.assertEqual((summary.cover, summary.cover_title, summary.cover_key), (self.file, "a" * 64 + ".penc", packet(72)))
        self.assertTrue(summary.latest)
        frappe.set_user(self.friend)
        self.assertEqual(keys.register(packet(32, 2), packet(72, 2))["public_key"], packet(32))
        self.assertRaises(frappe.PermissionError, keys.confirm, "0" * 64)
        self.assertEqual(keys.open_album(self.album)["packet"], packet(80))
        self.assertEqual(albums.shared_albums()[0].count, 1)
        row = albums.album_photos(self.album)["rows"][0]
        self.assertEqual(row.album_key, packet(72))
        self.assertEqual(albums.album_files(self.album), [self.file])
        self.assertEqual(keys.content(self.album, self.file).get_data()[:64], b"a" * 64)
        self.assertRaises(frappe.PermissionError, keys.owner_state, self.album)
        self.assertRaises(frappe.PermissionError, vault.preview, self.file)
        self.assertRaises(frappe.PermissionError, keys.add, self.album, self.epoch, self.items)
        frappe.set_user(self.owner)
        keys.revoke(self.album, self.epoch, self.friend, "b" * 32, {self.file: packet(72, 2)}, {}, packet(51))
        self.assertEqual(keys.owner_state(self.album)["items"], {self.file: packet(72, 2)})
        self.assertRaises(frappe.PermissionError, keys.add, self.album, self.epoch, self.items)
        frappe.set_user(self.friend)
        self.assertRaises(frappe.PermissionError, keys.content, self.album, self.file, "original")

    def test_member_with_edit_role_adds_own_photo(self):
        keys.share(self.album, self.epoch, self.friend, packet(80))
        drive.grant(albums.album_node(self.album), self.friend, drive.EDIT)
        frappe.set_user(self.friend)
        title = "b" * 64 + ".penc"
        own = drive.store(drive.library_folder(), title, b"PHS1" + (176).to_bytes(4, "big") + title[:64].encode() + bytes(154))
        self.assertEqual(keys.add(self.album, self.epoch, {own: packet(72, 3)}), 1)
        frappe.set_user(self.owner)
        self.assertEqual(keys.owner_state(self.album)["items"][own], packet(72, 3))
        self.assertEqual(albums.albums()[0].count, 2)

    def test_revoke_drops_disabled_members(self):
        keys.share(self.album, self.epoch, self.friend, packet(80))
        keys.share(self.album, self.epoch, albums.PUBLIC, "")
        change = (self.album, self.epoch, albums.PUBLIC, "b" * 32, {self.file: packet(72, 2)}, {}, packet(51))
        self.assertRaises(frappe.PermissionError, keys.revoke, *change)
        frappe.db.set_value("User", self.friend, "enabled", 0)
        keys.revoke(*change)
        self.assertEqual(keys.owner_state(self.album)["recipients"], {})

    def test_public_link_and_visibility(self):
        keys.share(self.album, self.epoch, albums.PUBLIC, "")
        frappe.set_user("Guest")
        self.assertTrue(keys.open_album(self.album)["public"])
        self.assertEqual(keys.content(self.album, self.file, "original").get_data()[:4], b"PHS1")
        frappe.set_user(self.owner)
        hidden.set_hidden([self.file])
        frappe.set_user("Guest")
        self.assertEqual(albums.album_photos(self.album)["rows"], [])
        self.assertRaises(frappe.PermissionError, keys.content, self.album, self.file)
        frappe.set_user(self.owner)
        hidden.set_hidden([self.file], False)
        keys.revoke(self.album, self.epoch, albums.PUBLIC, "c" * 32, {self.file: packet(72, 2)}, {}, packet(51))
        frappe.set_user("Guest")
        self.assertRaises(frappe.PermissionError, keys.open_album, self.album)

    def test_no_mixing(self):
        raw = library.TestEncryptedLibrary.node(self, "photo.jpg", "image/jpeg")
        self.assertRaises(frappe.PermissionError, albums.add_to_album, self.album, [raw])
        self.assertRaises(frappe.PermissionError, keys.add, self.album, self.epoch, {raw: packet(72)})
        self.assertEqual([row.name for row in albums.album_candidates(encrypted=1)["rows"]], [self.file])
        drive.grant(albums.album_node(self.album), self.friend, drive.READ)
        frappe.set_user(self.friend)
        self.assertFalse(albums.can_read(self.file, self.album))
        self.assertRaises(frappe.PermissionError, keys.open_album, self.album)
        self.assertRaises(frappe.PermissionError, keys.content, self.album, self.file)

    def test_password_expiry_and_preview_only(self):
        keys.share(self.album, self.epoch, albums.PUBLIC, "")
        albums.save_link_settings(self.album, password="fixture", allow_download=False)
        request = SimpleNamespace(cookies={}, headers={})
        with drive.as_user("Guest"), patch.object(frappe.local, "request", request, create=True):
            self.assertRaises(frappe.PermissionError, keys.content, self.album, self.file)
            request.cookies[f"photos_album_{self.album}"] = albums._token(self.album, "fixture")
            self.assertFalse(albums.album_photos(self.album)["rows"][0].download)
            self.assertEqual(keys.content(self.album, self.file).headers["Cache-Control"], "private, no-store")
            self.assertRaises(frappe.PermissionError, keys.content, self.album, self.file, "original")
            frappe.db.set_value("Photo Album", self.album, "link_expires_on", "2000-01-01 00:00:00")
            self.assertRaises(frappe.PermissionError, keys.open_album, self.album)

    def test_public_rotation_and_replaced_blob(self):
        keys.share(self.album, self.epoch, self.friend, packet(80))
        keys.share(self.album, self.epoch, albums.PUBLIC, "")
        self.assertRaises(
            frappe.PermissionError, keys.revoke, self.album, self.epoch, self.friend, "d" * 32, {}, {}, packet(51)
        )
        items = {self.file: packet(72, 2)}
        keys.revoke(self.album, self.epoch, self.friend, "d" * 32, items, {}, packet(51))
        with drive.as_user(self.friend):
            self.assertEqual(keys.open_album(self.album), {
                "epoch": "d" * 32, "packet": None, "public": True, "owner": False
            })
            self.assertEqual(albums.album_photos(self.album)["rows"][0].album_key, packet(72, 2))
        other = library.TestEncryptedLibrary.node(self, "b" * 64 + ".penc", vault.BINARY)
        blob = frappe.db.get_value(drive.NODE, other, "blob")
        frappe.db.set_value(drive.NODE, self.file, "blob", blob)
        frappe.db.set_value("Photo Metadata", self.file, "source", "vault:" + blob)
        frappe.set_user("Guest")
        self.assertRaises(frappe.PermissionError, keys.content, self.album, self.file)
        self.assertEqual(albums.album_photos(self.album)["rows"], [])
