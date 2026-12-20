import io
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from pypdf import PdfWriter

BACKEND = Path(__file__).resolve().parents[2] / "backend" / "src"
sys.path.insert(0, str(BACKEND))

from read.api import create_app


def document():
    stream = io.BytesIO()
    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.add_metadata({"/Title": "Original title"})
    writer.write(stream)
    return stream.getvalue()


class PaperEvents(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.events = []
        self.token = secrets.token_hex()
        self.auth = {"x-yy-read-token": self.token, "x-yy-control": "1"}
        self.client = self.start()

    def start(self):
        def notify():
            # A different database connection must see a committed row by
            # the time YY gets the wake-up, including the saved PDF.
            with sqlite3.connect(self.root / "library.sqlite3") as db:
                (uid,) = db.execute("SELECT paper_id FROM paper_outbox ORDER BY seq DESC LIMIT 1").fetchone()
            self.assertTrue((self.root / "files" / (uid + ".pdf")).is_file())
            self.events.append(uid)

        with patch.dict(os.environ, {"YY_READ_ORCA_DISABLED": "1"}, clear=True):
            app = create_app(self.root, self.token, paper_created=notify)
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test",
            headers={"x-yy-read-token": self.token},
        )
        self.addAsyncCleanup(client.aclose)
        return client

    async def upload(self, name="论文.pdf", status=201):
        result = await self.client.post("/api/read/files", files={"file": (name, document())})
        self.assertEqual(result.status_code, status, result.text)
        return result.json()

    async def test_private_committed_events_restart_and_pagination(self):
        client = self.client
        self.assertEqual((await client.get("/_yy/papers")).status_code, 403)
        self.assertEqual((await client.get("/_yy/papers", headers={**self.auth, "x-yy-read-token": "bad"})).status_code, 403)
        empty = (await client.get("/_yy/papers", headers=self.auth)).json()
        self.assertEqual(empty["events"], [])
        self.assertEqual(empty["latest"], 0)
        self.assertRegex(empty["libraryId"], r"^[0-9a-f]{32}$")
        await client.post("/api/read/folders", json={"name": "folder"})
        with patch("read.library.shutil.copyfileobj", side_effect=OSError):
            await self.upload(status=503)
        one = await self.upload()
        await self.upload(status=409)
        two = await self.upload("second.pdf")
        self.assertEqual(self.events, [one["id"], two["id"]])
        client = self.start()
        page = (await client.get("/_yy/papers?limit=1", headers=self.auth)).json()
        self.assertEqual(page["libraryId"], empty["libraryId"])
        self.assertEqual(page["latest"], 2)
        self.assertEqual(page["events"], [{"paperId": one["id"], "seq": 1, "created": one["modified"]}])
        tail = (await client.get("/_yy/papers?after=1", headers=self.auth)).json()
        self.assertEqual(tail["events"], [{"paperId": two["id"], "seq": 2, "created": two["modified"]}])
        endpoint = "/_yy/papers/" + page["libraryId"] + "/1"
        self.assertEqual((await client.get(endpoint)).status_code, 403)
        self.assertEqual((await client.post(endpoint, json={})).status_code, 403)
        self.assertEqual((await client.get("/_yy/papers/" + "f"*32 + "/1", headers=self.auth)).status_code, 409)
        private = (await client.get(endpoint, headers=self.auth)).json()
        self.assertEqual(private["paperId"], one["id"])
        self.assertEqual(private["path"], str(self.root.resolve() / "files" / (one["id"] + ".pdf")))
        self.assertIsNone(private["abstract"])
        self.assertNotIn("path", one)

    async def test_backfill_guard_content_replay_and_trash(self):
        paper = await self.upload()
        client = self.client
        uid = paper["id"]
        url = "/api/read/items/" + uid
        journal = (await client.get("/_yy/papers", headers=self.auth)).json()
        source = "/_yy/papers/" + journal["libraryId"] + "/1"
        body = {"paperId": uid, "abstract": "研究概要", "author": "作者", "title": "生成题名", "year": "2026"}

        async def update(status, **changes):
            result = await client.post(source, headers=self.auth, json={**body, **changes})
            self.assertEqual(result.status_code, status, result.text)
            return result.json()

        await update(422, path="untrusted")
        await update(422, year=2026)
        await update(422, abstract="\x00")
        await update(422, abstract="a" * 10001)
        await update(409, paperId="f" * 32)
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("UPDATE items SET author='本人' WHERE id=?", (uid,))
        self.assertEqual((await update(200))["updated"], ["abstract", "year"])
        self.assertEqual((await update(200, abstract="重复"))["updated"], [])
        details = (await client.get(url + "/metadata")).json()
        self.assertEqual(details["title"], "Original title")
        self.assertEqual(details["author"], "本人")
        self.assertEqual(details["abstract"], "研究概要")
        self.assertEqual(details["year"], "2026")
        self.assertNotIn("path", details)
        await client.patch(url, json={"deleted": True})
        self.assertEqual((await client.get(source, headers=self.auth)).status_code, 404)
        await update(404)
        await client.patch(url, json={"deleted": False})
        self.assertEqual((await client.get("/_yy/papers", headers=self.auth)).json(), journal)
        self.assertEqual(self.events, [uid])

    def test_worker_wakes_after_handshake_without_exposing_document(self):
        env = {key: value for key, value in os.environ.items() if not key.startswith("YY_READ_")}
        env.update(YY_READ_PORT="0", YY_READ_DATA=str(self.root), YY_READ_TOKEN=self.token, YY_READ_ORCA_DISABLED="1")
        with subprocess.Popen([sys.executable, "-B", "-m", "read"], env=env, cwd=BACKEND,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            port = json.loads(child.stdout.readline())["port"]
            with httpx.Client(base_url=f"http://127.0.0.1:{port}", headers=self.auth, trust_env=False) as client:
                res = client.post("/api/read/files", files={"file": ("test.pdf", document())})
                self.assertEqual(res.status_code, 201)
            # Close stdin and read through EOF so a missing event fails promptly.
            child.stdin.close()
            self.assertEqual(child.wait(timeout=8), 0)
            self.assertEqual(json.loads(child.stdout.read()), {"event": "read.paper.created"})
