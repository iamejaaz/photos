import base64
import io
import json
import secrets
from unittest import TestCase
from unittest.mock import patch

import frappe

from photos.api import device_link, vault


class TestPhotoVault(TestCase):
    def test_device_link_is_private_and_consumed_once(self):
        link_id = secrets.token_hex(32)
        packet = base64.b64encode(secrets.token_bytes(72)).decode()
        with patch.object(device_link, "_user", return_value="owner"):
            with self.assertRaises(frappe.PermissionError):
                device_link.offer(link_id, "other", packet)
            with self.assertRaises(frappe.ValidationError):
                device_link.offer(link_id, "owner", "bad")
            device_link.offer(link_id, "owner", packet)
            self.assertTrue(0 < frappe.cache.ttl(device_link._slot(link_id, "owner")) <= 300)
            with self.assertRaises(frappe.PermissionError):
                device_link.claim(link_id, "other")
            with patch.object(device_link, "_user", return_value="other"), self.assertRaises(frappe.ValidationError):
                device_link.claim(link_id, "other")
            self.assertEqual(device_link.claim(link_id, "owner"), packet)
            with self.assertRaises(frappe.ValidationError):
                device_link.claim(link_id, "owner")

    def test_wrapped_keys_only(self):
        envelope = {
            "v": 3,
            "salt": base64.b64encode(bytes(16)).decode(),
            "pass": base64.b64encode(bytes(72)).decode(),
            "recovery": base64.b64encode(bytes(72)).decode(),
        }
        self.assertTrue(vault._valid(json.dumps(envelope)))
        for change in ({"v": 1}, {"v": 2}, {"pass": "A" * 80}, {"salt": "!"}, {"recovery": None}, {"master": ""}):
            self.assertFalse(vault._valid(json.dumps(envelope | change)))

    def test_preview_stops_before_original(self):
        packet = b"a" * 64 + bytes(112)
        stream = io.BytesIO(b"PHS1" + len(packet).to_bytes(4, "big") + packet + b"original")
        self.assertEqual(vault._packet(stream, "a" * 64 + ".penc"), packet)
        self.assertEqual(stream.read(), b"original")

    def test_invalid_previews(self):
        packet = b"a" * 64 + bytes(112)
        body = len(packet).to_bytes(4, "big") + packet
        for data in (
            b"", b"PHE1" + body, b"PHE2" + body, b"PHS1" + body[:-1],
            b"PHS1" + (175).to_bytes(4, "big") + packet,
            b"PHS1" + (vault.MAX_PREVIEW + 1).to_bytes(4, "big") + bytes(vault.MAX_PREVIEW + 1),
            b"PHS1" + body.replace(b"a", b"Z"),
        ):
            with self.assertRaises(frappe.ValidationError):
                vault._packet(io.BytesIO(data))
        with self.assertRaises(frappe.ValidationError):
            vault._packet(io.BytesIO(b"PHS1" + body), "b" * 64 + ".penc")

    def test_refuse_cross_account_key_creation(self):
        with patch.object(vault, "_user", return_value="owner@example.com"):
            with self.assertRaises(frappe.PermissionError):
                vault.create("{}", "other@example.com")

    def test_server_generated_plaintext_blocked(self):
        from types import SimpleNamespace

        request = SimpleNamespace(method="POST", files={})
        with (
            patch.object(frappe, "local", SimpleNamespace(request=request)),
            patch.object(frappe, "session", SimpleNamespace(user="owner@example.com")),
            patch.object(vault, "enrolled") as enrolled,
        ):
            for prefix in ("/api/method/", "/api/v2/method/"):
                for method in vault.PLAINTEXT_METHODS:
                    request.path = prefix + method
                    enrolled.return_value = False
                    vault.guard_upload()
                    enrolled.return_value = True
                    with self.assertRaises(frappe.PermissionError), patch.object(
                        frappe, "throw", side_effect=frappe.PermissionError
                    ):
                        vault.guard_upload()
