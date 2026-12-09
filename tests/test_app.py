import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from app.main import create_app
from app.recognition import FRAME_SAMPLES


class StubRecognizer:
    name = "test"

    def transcribe(self, decode, language):
        return f"{language or 'auto'} {'final' if decode.final else 'partial'}"


class VoxnoteTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.database = f"sqlite:///{Path(self.directory.name) / 'voxnote.db'}"
        self.app = create_app(self.database, StubRecognizer)
        self.client = self.enterContext(TestClient(self.app))
        self.client.get("/").raise_for_status()

    def test_history_crud_search_and_workspace_isolation(self):
        original = {"title": "Team meeting", "text": "आज की meeting दो बजे है।"}
        created = self.client.post("/api/transcripts", json=original)
        self.assertEqual(created.status_code, 201)
        saved = created.json()
        path = f"/api/transcripts/{saved['id']}"
        self.assertEqual(self.client.get(path).json()["text"], original["text"])
        self.assertEqual(self.client.get("/api/transcripts", params={"q": "दो बजे"}).json()["items"], [saved])
        self.assertEqual(self.client.get("/api/transcripts", params={"q": "%"}).json()["items"], [])

        with TestClient(self.app) as other_browser:
            self.assertEqual(other_browser.get("/api/transcripts").json()["items"], [])
            self.assertEqual(other_browser.get(path).status_code, 404)
            self.assertEqual(other_browser.put(path, json=original).status_code, 404)
            self.assertEqual(other_browser.delete(path).status_code, 404)

        edited = {"title": "Updated meeting", "text": "The meeting is at three."}
        self.assertEqual(self.client.put(path, json=edited).json()["text"], edited["text"])
        self.assertEqual(self.client.delete(path).status_code, 204)
        self.assertEqual(self.client.get(path).status_code, 404)
        self.assertEqual(self.client.post("/api/transcripts", json={"title": " ", "text": " "}).status_code, 422)

    def test_saved_text_survives_application_restart(self):
        data = {"title": "Persisted", "text": "Saved to SQLite."}
        created = self.client.post("/api/transcripts", json=data).json()
        second_app = create_app(self.database, StubRecognizer)
        with TestClient(second_app, cookies=self.client.cookies) as restarted:
            response = restarted.get(f"/api/transcripts/{created['id']}")
            self.assertEqual(response.json()["text"], data["text"])

    def test_partial_precedes_pause_final_and_stop_flushes_last_utterance(self):
        audio = np.full(FRAME_SAMPLES, 3000, dtype="<i2").tobytes()
        silence = bytes(FRAME_SAMPLES * 2)
        with self.client.websocket_connect("/ws/transcribe", headers={"origin": "http://testserver"}) as ws:
            ws.send_text(json.dumps({"type": "start", "language": "hi"}))
            self.assertEqual(ws.receive_json(), {"type": "ready"})
            for _ in range(15):
                ws.send_bytes(audio)
            self.assertEqual(ws.receive_json(), {"type": "partial", "text": "hi partial"})
            for _ in range(8):
                ws.send_bytes(silence)
            self.assertEqual(ws.receive_json(), {"type": "final", "text": "hi final"})
            ws.send_bytes(audio)
            ws.send_bytes(audio)
            ws.send_text("stop")
            self.assertEqual(ws.receive_json(), {"type": "final", "text": "hi final"})
            self.assertEqual(ws.receive_json(), {"type": "done"})

    def test_malformed_audio_is_rejected(self):
        with self.client.websocket_connect("/ws/transcribe") as ws:
            ws.send_text('{"type":"start"}')
            self.assertEqual(ws.receive_json(), {"type": "ready"})
            ws.send_bytes(b"\x01")
            self.assertEqual(ws.receive_json()["type"], "error")


if __name__ == "__main__":
    unittest.main()
