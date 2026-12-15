import importlib
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch, AsyncMock
import asyncio
import requests
from fastapi.testclient import TestClient


class SpeechReviewTests(unittest.TestCase):
    def setUp(self):
        with patch.dict(os.environ, {"GEMINI_API_KEY":"test", "SUPABASE_URL":"https://example.invalid",
                                     "SUPABASE_SERVICE_KEY":"test", "STUDIO_STORAGE":"local"}):
            self.main = importlib.import_module("main")
        self.client = TestClient(self.main.app)
        self.addCleanup(self.client.close)

    def test_offline(self):
        with patch.object(self.main, "LOCAL_PRO_MODE", False), patch("requests.request", side_effect=requests.ConnectionError("private")):
            with self.client:
                self.assertEqual(self.client.get("/health").status_code, 200)
                self.assertEqual(self.client.get("/").status_code, 200)
                response = self.client.get("/ready")
                self.assertEqual(response.status_code, 503)
                self.assertNotIn("private", response.text)
                self.assertEqual(self.client.get("/admin/status").status_code, 401)

    def test_retry(self):
        with patch.object(self.main, "_bootstrap_superadmin", side_effect=[self.main.HTTPException(503), None]) as boot, \
             patch("asyncio.sleep", new_callable=AsyncMock) as sleep:
            asyncio.run(self.main._initialize_admin())
            sleep.assert_awaited_once_with(5)
            self.assertEqual(boot.call_count, 2)

    def test_short_dialogue(self):
        self.assertTrue(self.main._is_meaningful_transcript("TIMESTAMP: 00:00\nSPEAKER: Speaker 1\nDIALOGUE: Hola"))
        self.assertFalse(self.main._is_meaningful_transcript("TIMESTAMP: 00:00\nDIALOGUE: "))

    def test_review(self):
        def submit(content):
            return self.client.post("/review-speech", data={"phrase":"hola"},
                                    files={"media":("clip.webm",content,"video/webm")})
        with patch.dict(self.main.app.dependency_overrides):
            self.main.app.dependency_overrides[self.main.get_current_user] = lambda: dict(username="alice", unrestricted=False, plan="FREE")
            self.assertEqual(submit(b"bad").status_code, 403)
            self.main.app.dependency_overrides[self.main.require_pro] = lambda: dict(username="alice", unrestricted=True)
            self.assertEqual(submit(b"bad").status_code, 400)
            result = SimpleNamespace(text="Sugerencia")
            with patch.object(self.main, "generate_with_fallback", return_value=(result,"test")) as provider:
                self.assertEqual(submit(bytes.fromhex("1a45dfa3")).json()["review"], result.text)
                self.assertEqual(provider.call_args.kwargs["contents"][1].inline_data.mime_type, "video/webm")
