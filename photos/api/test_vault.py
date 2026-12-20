import base64
import io
import json
from unittest import TestCase
from unittest.mock import patch

import frappe

from photos.api import vault


class TestPhotoVault(TestCase):
    def test_wrapped_keys_only(self):
        envelope = {
            "v": 1,
            "salt": base64.b64encode(bytes(16)).decode(),
            "pass": base64.b64encode(bytes(60)).decode(),
            "recovery": base64.b64encode(bytes(60)).decode(),
        }
        self.assertTrue(vault._valid(json.dumps(envelope)))
        for change in ({"v": 2}, {"pass": ""}, {"salt": "!"}, {"recovery": None}, {"master": ""}):
            self.assertFalse(vault._valid(json.dumps(envelope | change)))

    def test_preview_stops_before_original(self):
        packet = bytes(100)
        stream = io.BytesIO(b"PHE1" + len(packet).to_bytes(4, "big") + packet + b"original")
        self.assertEqual(vault._packet(stream), packet)
        self.assertEqual(stream.read(), b"original")

    def test_invalid_previews(self):
        for data in (b"", b"ABCD", b"PHE1" + bytes(4), b"PHE1" + bytes.fromhex("ffffffff"), b"PHE1\0\0\0a"):
            with self.assertRaises(frappe.ValidationError):
                vault._packet(io.BytesIO(data))

    def test_dedup_scoped_to_active_personal_files(self):
        a, b = "a" * 64 + ".penc", "b" * 64 + ".penc"
        with (
            patch.object(vault, "_user", return_value="owner@example.com"),
            patch.object(vault.drive, "personal_root", return_value="personal"),
            patch.object(frappe, "get_all", return_value=[a]) as lookup,
        ):
            self.assertEqual(vault.missing([a, b, b]), [b])
            self.assertEqual(
                lookup.call_args.kwargs["filters"],
                {"root": "personal", "state": "Active", "kind": "file", "title": ["in", [a, b, b]]},
            )

    def test_refuse_cross_account_key_creation(self):
        with patch.object(vault, "_user", return_value="owner@example.com"):
            with self.assertRaises(frappe.PermissionError):
                vault.create("{}", "other@example.com")
