import importlib
import json
import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
import astra


class AstraTests(unittest.TestCase):
    def setUp(self):
        env = {"GEMINI_API_KEY":"test", "SUPABASE_URL":"https://example.invalid",
               "SUPABASE_SERVICE_KEY":"test", "STUDIO_STORAGE":"local", "OPENAI_API_KEY":"test"}
        change = patch.dict(os.environ, env)
        change.start()
        self.addCleanup(change.stop)
        self.app = importlib.import_module("main")
        self.client = TestClient(self.app.app)
        self.addCleanup(self.client.close)
        self.project = {"transcript":"TIMESTAMP: 00:00\nDIALOGUE: Inicio\n---\nTIMESTAMP: 00:04\nDIALOGUE: Fin",
                        "duration":8,"montage":"","mode":"edit","messages":[{"role":"user","content":"Cortá"}]}
        self.user = {"username":"qa","unrestricted":False,"plan":"PRO"}
        overrides = patch.dict(self.app.app.dependency_overrides,{self.app.get_current_user:lambda:self.user})
        overrides.start()
        self.addCleanup(overrides.stop)
        buckets = patch.object(self.app,"_rate_limit_buckets",{})
        buckets.start()
        self.addCleanup(buckets.stop)

    def submit(self):
        return self.client.post("/astra/chat",json=self.project)

    @patch("astra.requests.post")
    def test_modes(self, post):
        cuts = [{"start":"00:00","end":end,"label":"Inicio"} for end in ("00:04","00:02","00:10","00:00")]
        part = {"type":"output_text","text":json.dumps({"reply":"Propuesta","cuts":cuts})}
        post.return_value.json.return_value = {"status":"completed","output":[{"type":"message","content":[part]}]}
        self.assertEqual(self.submit().json()["cuts"], cuts[:1])
        self.assertFalse(post.call_args.kwargs["json"]["store"])
        self.project.update(mode="ask",frame="data:image/jpeg;base64,AAAA")
        self.assertEqual(self.submit().json()["cuts"], [])
        self.assertEqual(post.call_args.kwargs["json"]["input"][0]["content"][1]["type"], "input_image")
        self.project.update(mode="auto",duration=3)
        self.assertEqual(self.submit().json()["cuts"], [])

    @patch("astra.requests.post")
    def test_access(self, post):
        self.user["plan"]="FREE"
        self.assertEqual(self.submit().status_code,403)
        self.user["plan"]="PRO"
        os.environ.pop("OPENAI_API_KEY")
        self.assertEqual(self.submit().status_code,503)
        post.assert_not_called()

    @patch("astra.requests.post")
    def test_failure(self, post):
        post.return_value.status_code=429
        self.assertEqual(self.submit().status_code,429)
        post.return_value.status_code=200
        post.return_value.json.return_value={"status":"incomplete"}
        self.assertEqual(self.submit().status_code,502)
        self.assertNotIn("qa",self.app._user_active_jobs)

    @patch("astra.requests.post")
    def test_whisper(self, post):
        post.return_value.json.return_value={"segments":[{"start":4,"text":"Hola"}]}
        self.assertEqual(self.app._normalize_engine("openai"),"openai")
        with patch.object(self.app,"convert_to_clean_audio",return_value=__file__ + ".mp3"):
            from pathlib import Path
            path = Path(__file__ + ".mp3")
            path.write_bytes(b"test")
            self.addCleanup(path.unlink, missing_ok=True)
            text=self.app._process_single_video_file("test",engine="openai")
        self.assertIn("00:04",text)
        self.assertIn("Hola",text)
        self.assertEqual(post.call_args.kwargs["data"]["model"],"whisper-1")
