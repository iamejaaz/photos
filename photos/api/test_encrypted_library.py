import json
from types import SimpleNamespace
from unittest.mock import patch

import frappe
from frappe.tests import IntegrationTestCase
from suite.drive._core.nodes import create_empty_file
from suite.drive.framework import principals_for
from suite.tests.utils import ensure_user

from photos import drive
from photos.api import account, albums, hidden, legacy, photos, vault


class TestEncryptedLibrary(IntegrationTestCase):
    def setUp(self):
        super().setUp()
        self.owner = f"fixture-{frappe.generate_hash(length=12).lower()}@example.com"
        ensure_user(self.owner)
        self.addCleanup(frappe.set_user, frappe.session.user)
        frappe.set_user(self.owner)
        self.folder = drive.library_folder()
        self.title = "a" * 64 + ".penc"
        self.enroll()
        self.file = self.node(self.title, vault.BINARY)

    def enroll(self):
        envelope = {"v": 3, "salt": "A" * 22 + "==", "pass": "A" * 96, "recovery": "B" * 96}
        frappe.get_doc({"doctype": "Photo Vault", "user": self.owner, "envelope": json.dumps(envelope)}).insert(
            ignore_permissions=True
        )

    def node(self, title, mime):
        if vault.TITLE.fullmatch(title):
            packet = b"PHS1" + (176).to_bytes(4, "big") + title[:64].encode() + bytes(112 + 42)
            return drive.store(self.folder, title, packet)
        name = create_empty_file(principals_for(self.owner), self.folder, title)
        frappe.db.set_value(drive.NODE, name, "mime", mime)
        return name

    def test_passkey_is_bound_to_current_account_and_reset(self):
        envelope = vault.status()["envelope"]
        packet = json.dumps({"id": "fixture", "salt": "A" * 43 + "=", "wrapped": "B" * 96})
        with self.assertRaises(frappe.PermissionError):
            vault.add_passkey("other@example.com", envelope, packet)
        with self.assertRaises(frappe.ValidationError):
            vault.add_passkey(self.owner, envelope, "{}")
        for _ in range(2):
            self.assertTrue(vault.add_passkey(self.owner, envelope, packet))
        self.assertEqual(vault.status()["passkeys"], [packet])
        other = packet.replace("fixture", "other")
        self.assertTrue(vault.add_passkey(self.owner, envelope, other))
        self.assertEqual(vault.status()["passkeys"], [packet, other])
        updated = json.dumps({**json.loads(envelope), "pass": "C" * 96})
        vault.rewrap(self.owner, envelope, updated)
        self.assertFalse(vault.status()["passkeys"])
        with self.assertRaises(frappe.PermissionError):
            vault.add_passkey(self.owner, envelope, packet)

    def test_upload_index_is_owner_only(self):
        import base64

        packet = base64.b64encode(bytes(60)).decode()
        self.assertRaises(frappe.ValidationError, vault.set_index, self.file, "x")
        vault.set_index(self.file, packet)
        self.assertEqual(vault.index(), ((self.file, self.title, None, packet, None),))
        other = f"recipient-{frappe.generate_hash(length=12).lower()}@example.com"
        ensure_user(other)
        with drive.as_user(other):
            self.assertRaises(frappe.PermissionError, vault.set_index, self.file, packet)
            self.assertFalse(vault.index())

    def test_encrypted_only_counts_and_cover(self):
        self.assertFalse(photos.has_media())
        self.assertEqual(photos.folders(), [])
        self.assertTrue(photos.has_media(encrypted=1))
        (folder,) = photos.folders(encrypted=1)
        self.assertEqual(folder["name"], self.folder)
        self.assertEqual(folder["count"], 1)
        self.assertEqual(folder["cover"], self.file)
        self.assertEqual(folder["encrypted_title"], self.title)
        self.assertEqual(photos.library_media(self.owner), [])

    def test_local_search_includes_archived_media_without_sending_text(self):
        legacy = self.node("archived.jpg", "image/jpeg")
        photos.set_archived([self.file, legacy])
        self.assertEqual(photos.timeline(encrypted=1)["rows"], [])
        rows = photos.timeline(encrypted=1, local_search=1)["rows"]
        self.assertEqual({row.name for row in rows}, {self.file, legacy})
        self.assertEqual([row.name for row in photos.timeline(local_search=1)["rows"]], [legacy])

    def queue_trash(self):
        with patch.object(photos, "EMPTY_TRASH_INLINE", 0), patch.object(frappe, "enqueue") as enqueue:
            self.assertTrue(photos.empty_trash(encrypted=1)["queued"])
        return enqueue.call_args.kwargs

    def test_queued_trash_keeps_authorized_scope_after_session_change(self):
        later = self.node("b" * 64 + ".penc", vault.BINARY)
        hidden.set_hidden([self.file])
        drive.trash([self.file])
        with patch.object(hidden, "_unlocked", return_value=True):
            args = self.queue_trash()
        drive.trash([later])
        frappe.set_user(self.owner)
        self.assertFalse(hidden._unlocked())
        count = photos.delete_trashed(
            args["names"], args["user"], args["encrypted"], args.get("include_hidden", False)
        )
        self.assertEqual(count, 1)
        self.assertFalse(frappe.db.exists(drive.NODE, self.file))
        self.assertEqual(photos._trash_names(1), [later])

    def test_empty_trash_respects_scope_and_counts(self):
        document = self.node("notes.pdf", "application/pdf")
        drive.trash([self.file, document])
        self.assertEqual(photos.empty_trash()["count"], 0)
        self.assertEqual(photos.trash(encrypted=1)["rows"][0].name, self.file)
        self.assertEqual(photos.empty_trash(encrypted=1)["count"], 1)
        self.assertFalse(frappe.db.exists(drive.NODE, self.file))
        self.assertTrue(frappe.db.exists(drive.NODE, document))

    def test_queued_recheck_preserves_restored_hidden_and_new_items(self):
        later = self.node("b" * 64 + ".penc", vault.BINARY)
        private = self.node("c" * 64 + ".penc", vault.BINARY)
        hidden.set_hidden([private])
        drive.trash([self.file, private])
        args = self.queue_trash()
        self.assertEqual(args["names"], [self.file])
        self.assertEqual(args["encrypted"], 1)
        drive.restore([self.file])
        drive.trash([later])
        self.assertEqual(photos.delete_trashed(args["names"], self.owner, args["encrypted"]), 0)
        self.assertEqual(frappe.db.get_value(drive.NODE, self.file, "state"), "Active")
        self.assertEqual(photos._trash_names(1), [later])
        self.assertTrue(frappe.db.exists(drive.NODE, private))

    def test_failed_purge_does_not_claim_success(self):
        drive.trash([self.file])
        with patch.object(drive, "purge_trashed", return_value={"ok": [], "failed": [self.file]}):
            result = photos.empty_trash(encrypted=1)
        self.assertEqual(result, {"count": 0, "remaining": 1, "queued": False})
        self.assertEqual(photos._trash_names(1), [self.file])

    def test_drive_guard_scopes_uploads_to_enrolled_media(self):
        def create(filename, mime, **options):
            fields = {"filename": filename, "mime": mime, "parent_node": self.folder, **options}
            request = SimpleNamespace(method="POST", path="/api/suite/drive/uploads")
            previous = getattr(frappe.local, "request", None)
            try:
                frappe.local.request = request
                with patch.object(frappe, "form_dict", fields):
                    vault.guard_upload()
            finally:
                frappe.local.request = previous

        frappe.db.delete("Photo Vault", {"user": self.owner})
        create("notes.pdf", "application/pdf")
        create("trip.jpg", "image/jpeg")
        with self.assertRaises(frappe.PermissionError):
            create(self.title, vault.BINARY)
        self.enroll()
        create("notes.pdf", "application/pdf")
        create(self.title, vault.BINARY)
        for filename, mime in (
            ("trip.jpg", vault.BINARY),
            ("trip", "video/mp4"),
            ("bad.penc", vault.BINARY),
        ):
            with self.assertRaises(frappe.PermissionError):
                create(filename, mime)
        with self.assertRaises(frappe.PermissionError):
            create(self.title, vault.BINARY, replaces=self.file)

    def test_local_search_metadata_scope(self):
        legacy = self.node("trip.mp4", "video/mp4")
        frappe.get_doc({
            "doctype": "Photo Metadata",
            "file": legacy,
            "taken_on": "2025-10-08 12:00:00",
            "labels": "sunset",
            "text": "receipt",
            "place": "Paris",
        }).insert(ignore_permissions=True)
        for name, concealed in [("Ada Lovelace", 0), ("Private", 1)]:
            person = frappe.get_doc({
                "doctype": "Photo Person", "person_name": name, "hidden": concealed
            }).insert(ignore_permissions=True)
            frappe.get_doc({
                "doctype": "Photo Face", "file": legacy, "person": person.name, "not_a_face": 0
            }).insert(ignore_permissions=True)
        result = photos.timeline(local_search=1)
        self.assertIn("last year", result["search_ranges"])
        (row,) = result["rows"]
        self.assertEqual(set(row.search_terms), {"sunset", "receipt", "Ada Lovelace"})
        self.assertEqual(row.place, "Paris")
        (matched,) = photos.timeline(search="videos 2025")["rows"]
        self.assertEqual(matched.name, legacy)
        self.assertNotIn("search_terms", matched)
        hidden.set_hidden([legacy])
        self.assertEqual(photos.timeline(local_search=1)["rows"], [])

    def test_unrelated_drive_files_are_not_encrypted_photos(self):
        other = drive.create_folder(drive.personal_root(), "Not Photos")
        note = drive.store(other, "notes.penc", b"notes")
        canonical = drive.store(other, "c" * 64 + ".penc", b"also not media")
        renamed = drive.store(self.folder, "document.penc", b"ordinary")
        drive.rename(renamed, "d" * 64 + ".penc")
        self.assertEqual([row.name for row in vault.library()], [self.file])
        self.assertEqual(vault.missing([self.title, "c" * 64 + ".penc"]), ["c" * 64 + ".penc"])
        for name in [note, canonical, renamed]:
            with self.assertRaises(frappe.PermissionError):
                vault.original(name)
        drive.trash([note, canonical, renamed, self.file])
        self.assertEqual(photos.empty_trash(encrypted=1)["count"], 1)
        for name in [note, canonical, renamed]:
            self.assertTrue(frappe.db.exists(drive.NODE, name))
        frappe.db.delete("Photo Vault", {"user": self.owner})
        self.assertIsNone(vault.status()["envelope"])

    def test_replaced_content_is_not_selected_by_queued_deletion(self):
        drive.trash([self.file])
        other = drive.store(self.folder, "note.bin", b"unrelated")
        blob = frappe.db.get_value(drive.NODE, other, "blob")
        frappe.db.set_value(drive.NODE, self.file, "blob", blob)
        self.assertEqual(photos.delete_trashed([self.file], self.owner, 1), 0)
        self.assertTrue(frappe.db.exists(drive.NODE, self.file))

    def test_owner_hidden_and_other_account_reads(self):
        self.assertEqual(vault.missing([self.title, self.title]), [])
        self.assertEqual(len(vault.preview(self.file).data), 176)
        hidden.set_hidden([self.file])
        with self.assertRaises(frappe.PermissionError):
            vault.preview(self.file)
        other = f"other-{frappe.generate_hash(length=12).lower()}@example.com"
        ensure_user(other)
        with drive.as_user(other):
            self.assertEqual(vault.library(), [])
            self.assertEqual(vault.missing([self.title]), [self.title])
            with self.assertRaises(frappe.PermissionError):
                vault.original(self.file)
        frappe.db.delete("Photo Vault", {"user": self.owner})
        with self.assertRaises(frappe.ValidationError):
            vault.status()

    def test_confirmed_account_cleanup_keeps_keys_until_purged(self):
        email = "old-" + self.owner
        with self.assertRaises(frappe.PermissionError):
            account.purge_library(self.owner, email)
        frappe.get_doc({
            "doctype": account.DELETION_REQUEST, "name": self.owner, "email": email, "status": "Deleted"
        }).db_insert()
        unrelated = drive.store(self.folder, "notes.bin", b"unrelated")
        drive.trash([self.file])
        root = drive.personal_root()
        frappe.db.set_value("Drive Root", root, "state", "Archived")
        self.assertIsNone(drive.personal_root(create=False))
        with patch.object(frappe.db, "commit"):
            with patch.object(drive, "purge", return_value={"ok": []}), patch.object(frappe, "log_error"):
                account.purge_library(self.owner, email)
            self.assertTrue(vault.enrolled(self.owner))
            account.purge_library(self.owner, email)
        self.assertFalse(vault.enrolled(self.owner))
        self.assertFalse(frappe.db.exists(drive.NODE, self.file))
        self.assertTrue(frappe.db.exists(drive.NODE, unrelated))

    def test_unregistered_upload_is_never_read_counted_or_purged(self):
        frappe.db.delete("Photo Metadata", {"file": self.file})
        self.assertEqual(vault.library(), [])
        self.assertEqual(vault.missing([self.title]), [self.title])
        self.assertFalse(photos.timeline(encrypted=1)["rows"])
        with self.assertRaises(frappe.PermissionError):
            vault.preview(self.file)
        drive.trash([self.file])
        self.assertEqual(photos.empty_trash(encrypted=1)["count"], 0)
        self.assertTrue(frappe.db.exists(drive.NODE, self.file))

    def test_partial_purge_keeps_surviving_privacy_rows(self):
        removed = self.node("removed.jpg", "image/jpeg")
        kept = self.node("kept.mp4", "video/mp4")
        hidden.set_hidden([removed, kept, self.file])
        photos.set_archived([removed, kept, self.file])
        purge = drive.purge

        def partial(names):
            self.assertEqual(set(names), {removed, kept})
            return purge([removed])

        with (
            patch.object(frappe.db, "commit"),
            patch.object(frappe, "log_error"),
            patch.object(drive, "purge", side_effect=partial),
        ):
            account.purge_library(self.owner)
        for doctype in ("Photo Hidden", "Photo Archive"):
            rows = frappe.get_all(doctype, filters={"user": self.owner}, pluck="file")
            self.assertEqual(set(rows), {kept, self.file})
        # Retry the remaining plaintext item and exercise the full-success cleanup path.
        with patch.object(frappe.db, "commit"):
            account.purge_library(self.owner)
        self.assertTrue(vault.enrolled(self.owner))
        for doctype in ("Photo Hidden", "Photo Archive"):
            self.assertEqual(frappe.get_all(doctype, filters={"user": self.owner}, pluck="file"), [self.file])
        self.assertFalse(frappe.db.exists(drive.NODE, kept))
        self.assertFalse(frappe.db.exists(drive.NODE, removed))
        self.assertTrue(frappe.db.exists(drive.NODE, self.file))
        self.assertEqual(photos.timeline(encrypted=1)["rows"], [])

    def test_album_picker_and_writes_exclude_ciphertext(self):
        legacy = self.node("ordinary.jpg", "image/jpeg")
        album = albums.create_album("Fixture")
        self.assertFalse(albums.get_album(album).allow_plaintext_upload)
        for op in ("write", "selfie"):
            with self.assertRaises(frappe.PermissionError):
                albums.album_upload_access(album, op)
        self.assertEqual([row.name for row in albums.album_candidates()["rows"]], [legacy])
        for invalid in (self.file, self.node("notes.penc", vault.BINARY)):
            with self.assertRaises(frappe.PermissionError):
                albums.add_to_album(album, [legacy, invalid])
        hidden.set_hidden([legacy])
        with self.assertRaises(frappe.PermissionError):
            albums.add_to_album(album, [legacy])
        hidden.set_hidden([legacy], False)
        self.assertFalse(frappe.db.exists("Photo Album Item", {"album": album}))
        self.assertEqual(albums.add_to_album(album, [legacy]), 1)
        self.assertEqual(albums.album_files(album), [legacy])

    def test_legacy_album_upload_access(self):
        frappe.db.delete("Photo Vault", {"user": self.owner})
        album = albums.create_album("Fixture")
        self.assertTrue(albums.get_album(album).allow_plaintext_upload)
        for op in ("write", "selfie"):
            self.assertEqual(albums.album_upload_access(album, op)["user"], self.owner)
        with self.assertRaises(frappe.PermissionError):
            albums.album_upload_access(album, "unknown")

    def test_library_cutover_preserves_access_and_rejects_missing_keys(self):
        import base64
        import hashlib
        from io import BytesIO

        from nacl.public import PrivateKey, SealedBox
        from PIL import Image
        from suite.drive._core.versions import read_version, restore_version, take_version

        from photos.api import album_keys
        from photos.patches import encrypt_library as migration

        image = BytesIO()
        Image.new("RGB", (32, 32), "orange").save(image, "JPEG")
        source = drive.store(self.folder, "test.jpg", image.getvalue())
        seq = take_version(principals_for(self.owner), source)
        frappe.get_doc({"doctype": "Photo Metadata", "file": source, "taken_on": "2021-03-04 05:06:07",
                        "place": "Example Town", "things": "Food, Beach"}).insert(ignore_permissions=True)
        drive.set_favourite(source, True)
        album = albums.create_album("Fixture", [source])
        upload = drive.store(drive.ensure_folder(self.folder, "Fixture uploads"), "upload.jpg", image.getvalue())
        self.assertIn(upload, [row.name for row in migration._sources(self.owner)])
        drive.purge([upload])
        checksum = hashlib.sha256(image.getvalue()).hexdigest()
        frappe.db.set_value("Photo Metadata", source, "copied_blob", frappe.db.get_value(drive.NODE, source, "blob"))
        self.assertEqual([(row.name, row.checksum) for row in legacy.copies()], [(source, checksum)])
        self.assertIsNone(migration._recipient(self.owner))
        secret = PrivateKey.generate()
        registered = album_keys.register(base64.b64encode(bytes(secret.public_key)).decode(),
                                         base64.b64encode(bytes(72)).decode())
        self.assertIsNone(migration._recipient(self.owner))
        challenge = SealedBox(secret).decrypt(base64.b64decode(registered["challenge"]))
        album_keys.confirm(hashlib.sha256(b"photos-confirm:" + challenge).hexdigest())
        owner = migration._recipient(self.owner)
        files, group = next(migration._groups(migration._sources(self.owner)))
        self.assertEqual(group, {album})
        for field, value, reason in (
            ("size", 0, "missing_content"),
            ("live_video", "missing", "incomplete_pair"),
            ("mime", "video/unknown", "unsupported_format"),
        ):
            with patch.dict(files[0], {field: value}), self.assertRaisesRegex(migration.Deferred, reason):
                migration._migrate(self.owner, files, group, owner, False)
        version = frappe.db.get_value("Drive Node Version", {"node": source, "seq": seq}, "name")
        frappe.db.set_value("Drive Node Version", version, "size", 0)
        with self.assertRaisesRegex(migration.Deferred, "unsupported_version"):
            migration._migrate(self.owner, files, group, owner, False)
        frappe.db.set_value("Drive Node Version", version, "size", len(image.getvalue()))
        frappe.db.set_value("Photo Album", album, "description", "Fixture notes")
        friend = f"recipient-{frappe.generate_hash(length=12).lower()}@example.com"
        ensure_user(friend)
        with drive.as_user(friend):
            pair = PrivateKey.generate()
            record = frappe.get_doc({
                "doctype": "Photo Vault", "user": friend,
                "envelope": frappe.db.get_value("Photo Vault", {"user": self.owner}, "envelope"),
                "sharing_key": base64.b64encode(bytes(pair.public_key)).decode(),
                "private_key": base64.b64encode(bytes(72)).decode(),
            }).insert(ignore_permissions=True)
        drive.grant(albums.album_node(album), friend, drive.EDIT)
        drive.grant(source, friend, drive.READ)
        with self.assertRaisesRegex(migration.Deferred, "recipient_key"):
            migration._migrate(self.owner, files, group, owner, False)
        record.db_set("confirmed_key", album_keys.fingerprint(record))
        drive.grant(albums.album_node(album), albums.PUBLIC, drive.READ)
        self.assertEqual(migration._migrate(self.owner, files, group, owner, False), "eligible")
        with patch.object(migration, "_store", side_effect=OSError()):
            self.assertRaises(OSError, migration._migrate, self.owner, files, group, owner, True)
        self.assertEqual(frappe.db.get_value(drive.NODE, source, "blob"), files[0].blob)
        frappe.db.set_value("Photo Vault", {"user": self.owner}, "old_app_seen", frappe.utils.now_datetime())
        migration.run()
        self.assertTrue(migration._sources(self.owner))
        frappe.db.set_value("Photo Vault", {"user": self.owner}, "old_app_seen", None)
        self.assertEqual(migration._migrate(self.owner, files, group, owner, True), "verified")
        self.assertFalse(migration._sources(self.owner))
        self.assertTrue(frappe.db.exists(drive.FAVOURITE, {"node": source, "user": self.owner}))
        self.assertIn((2021, 3), [(m.year, m.month) for m in photos.months(encrypted=1)])
        from nacl.bindings import crypto_aead_xchacha20poly1305_ietf_decrypt as opened

        ((name, _title, header, packet, _edits),) = vault.index()
        packet = base64.b64decode(packet)
        collection = SealedBox(secret).decrypt(base64.b64decode(header.split(".")[0]))
        self.assertEqual(json.loads(opened(packet[24:], f"PHS1:index:{name}".encode(), packet[:24], collection)),
                         {"place": "Example Town", "things": "Food, Beach"})
        self.assertEqual(name, source)
        self.assertEqual([(row.name, row.checksum) for row in legacy.copies()], [(source, checksum)])
        self.assertEqual(legacy.retire({source: self.title, self.file: self.title}), 1)
        self.assertEqual(frappe.db.get_value(drive.NODE, self.file, "state"), "Trashed")
        self.assertEqual(frappe.db.get_value(drive.NODE, source, "state"), "Active")
        self.assertFalse(legacy.copies())
        frappe.db.set_value("File Blob", files[0].blob, "modified", "2023-01-01 12:00:00", update_modified=False)
        with drive.as_user("Administrator"):
            self.assertRaises(frappe.ValidationError, migration.execute, self.owner, True, True)
            self.assertEqual(migration.execute(self.owner, True)["cleanup_pending"], 1)
        self.assertTrue(frappe.db.exists("File Blob", files[0].blob))
        self.assertFalse(vault.opened(self.file))
        migration.run()
        self.assertTrue(frappe.db.exists("File Blob", files[0].blob))
        self.assertTrue(vault.opened(source))
        migration.run()
        self.assertTrue(frappe.db.exists("File Blob", files[0].blob))
        with drive.as_user(self.owner):
            self.assertTrue(vault.saved_recovery())
        migration.run()
        self.assertFalse(frappe.db.exists("File Blob", files[0].blob))
        self.assertEqual(albums.album_photos(album)["rows"][0].name, source)
        self.assertIn("X-Photos-Keys", vault.preview(source).headers)
        with read_version(principals_for(self.owner), source, seq) as version:
            self.assertEqual(version.read(4), b"PHS2")
        restore_version(principals_for(self.owner), source, seq)
        self.assertEqual(vault.preview(source).status_code, 200)
        state = album_keys.owner_state(album)
        self.assertTrue(state["public"])
        with drive.as_user(friend):
            self.assertTrue(albums.album_access(album)["write"])
            packet = albums.shared_albums()[0].key_packet
            self.assertEqual(SealedBox(pair).decrypt(base64.b64decode(packet)),
                             SealedBox(secret).decrypt(base64.b64decode(state["epoch"][2:])))
            header = vault.preview(source).headers["X-Photos-Keys"]
            self.assertNotEqual(header, frappe.db.get_value("Photo Metadata", source, "library_keys"))
        drive.revoke(source, friend)
        with drive.as_user(friend):
            self.assertRaises(frappe.PermissionError, vault.preview, source)
            self.assertEqual(album_keys.open_album(album)["packet"], packet)
        self.assertFalse(frappe.db.get_value("Photo Album", album, "description"))
        with drive.as_user("Guest"):
            self.assertTrue(album_keys.open_album(album)["public"])
            self.assertEqual(album_keys.content(album, source, "original").get_data()[:4], b"PHS2")
        album_keys.share(album, state["epoch"], albums.PUBLIC, "")
        self.assertRaises(ValueError, migration._migrate, self.owner, files, set(), owner, True)
