import asyncio
import io
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import HTTPException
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

    async def test_deleted_files_require_matching_consent_and_retire_stale_results(self):
        uid = (await self.upload())["id"]
        name = "Paper · " + uid[:12] + ".md"
        root = "/_yy/papers"
        url = "/api/read/items/" + uid + "/metadata"
        submit = root + "/request/" + uid
        book = (await self.client.get(root, headers=self.auth)).json()["libraryId"]
        bot = {"since": None, "botId": "bot"}

        async def post(path, body, status=200):
            r = await self.client.post(path, headers=self.auth, json=body)
            self.assertEqual(r.status_code, status, r.text)
            return r.json()

        async def presence(seq, summary, citation, **extra):
            change = dict(paperId=uid, seq=seq, noteName=name, summary=summary, citation=citation)
            return await post(root + "/links", {"libraryId": book, "changes": [change], **extra})

        def task(seq):
            return f"{root}/{book}/{seq}"

        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("UPDATE items SET abstract='Original abstract.' WHERE id=?", (uid,))
        self.assertEqual((await self.client.get(root + "/links")).status_code, 403)
        await post(submit, {**bot, "includeCitations": True}, 409)
        await post(submit, {**bot, "summaryOnly": True}, 409)
        data = {"paperId": uid, "noteName": name, "abstract": "原小记摘要", "citationCount": 9}
        await post(task(1), {**data, "noteName": "../" + name}, 422)
        await post(task(1), data)
        await post(root + "/backfill", {"enabled": True, "botId": "bot"})
        await presence(1, False, True)
        meta = (await self.client.get(url)).json()
        self.assertEqual((meta["noteMissing"], meta["citationCount"], meta["noteAbstract"]), ("summary", 9, None))
        self.assertEqual(meta["abstract"], "Original abstract.")
        self.assertFalse((await post(root + "/backfill/next", bot))["queued"])
        await post(submit, bot, 409)
        await post(submit, {**bot, "summaryOnly": True})
        self.assertEqual((await presence(1, False, False))["changed"], 0)
        await post(task(2), {**data, "citationCount": 2}, 409)
        await post(task(2), {**data, "abstract": "新小记摘要"})
        self.assertEqual((await presence(1, False, False))["changed"], 0)
        await presence(2, True, False)
        self.assertFalse((await post(root + "/backfill/next", bot))["queued"])
        await post(submit, {**bot, "summaryOnly": True}, 409)
        await post(submit, {**bot, "includeCitations": True})
        await post(task(3), {**data, "citationCount": 2})
        meta = (await self.client.get(url)).json()
        self.assertNotIn("noteMissing", meta)
        self.assertEqual((meta["abstract"], meta["noteAbstract"], meta["citationCount"]),
                         ("Original abstract.", "新小记摘要", 2))
        await presence(3, False, False)
        await post(submit, {**bot, "includeCitations": True}, 409)
        self.assertFalse((await post(root + "/backfill/next", bot))["queued"])
        await post(submit, bot)
        await post(task(4), {**data, "abstract": "再次补全", "citationCount": 27})
        meta = (await self.client.get(url)).json()
        self.assertEqual((meta["abstract"], meta["noteAbstract"], meta["citationCount"]),
                         ("Original abstract.", "再次补全", 27))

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

    async def test_verify_quotes_is_bound_to_the_private_event_and_does_not_write(self):
        uid = (await self.upload())["id"]
        client = self.client
        outbox = (await client.get("/_yy/papers", headers=self.auth)).json()
        path = "/_yy/papers/" + outbox["libraryId"] + "/1/verify-quotes"
        payload = {"paperId": uid, "quotes": [{"page": 1, "text": "The result increased."}]}
        meta = "/api/read/items/" + uid + "/metadata"
        before = (await client.get(meta)).json()
        self.assertEqual((await client.post(path, json=payload)).status_code, 403)
        for fields, status in [
            ({"paperId": "f" * 32}, 409), ({"path": "other.pdf"}, 422), ({"quotes": []}, 422),
            ({"quotes": [{"page": 2, "text": "Another line."}]}, 422),
        ]:
            response = await client.post(path, headers=self.auth, json={**payload, **fields})
            self.assertEqual(response.status_code, status)
        result = await client.post(path, headers=self.auth, json=payload)
        self.assertEqual(result.json(), {"verified": False, "page": 1, "reason": "unreadable"})
        self.assertEqual((await client.get(meta)).json(), before)
        await client.patch("/api/read/items/" + uid, json={"deleted": True})
        self.assertEqual((await client.post(path, headers=self.auth, json=payload)).status_code, 404)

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
        self.assertIsNone(details["noteAbstract"])
        self.assertEqual(details["year"], "2026")
        self.assertNotIn("path", details)
        await client.patch(url, json={"deleted": True})
        self.assertEqual((await client.get(source, headers=self.auth)).status_code, 404)
        await update(404)
        await client.patch(url, json={"deleted": False})
        self.assertEqual((await client.get("/_yy/papers", headers=self.auth)).json(), journal)
        self.assertEqual(self.events, [uid])

    async def test_keep_original_and_note_summary_when_both_exist(self):
        paper = await self.upload()
        self.assertIsNone(paper["citationCount"])
        uid = paper["id"]
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("UPDATE items SET abstract='Original abstract.' WHERE id=?", (uid,))
        events = (await self.client.get("/_yy/papers", headers=self.auth)).json()
        source = "/_yy/papers/" + events["libraryId"] + "/1"
        for count in (0, -1, 1.5, "2", True, 2**63, 10**30):
            response = await self.client.post(source, headers=self.auth,
                                              json={"paperId": uid, "abstract": "无效", "citationCount": count})
            self.assertEqual(response.status_code, 422, response.text)
        for text, count in (("小记的中文摘要", 127), ("意外重放", 1)):
            response = await self.client.post(source, headers=self.auth,
                                              json={"paperId": uid, "abstract": text, "citationCount": count})
            self.assertEqual(response.status_code, 200)
        client = self.start()
        url = "/api/read/items/" + uid
        for item in ((await client.get(url + "/metadata")).json(), (await client.get("/api/read/items")).json()[0],
                     (await client.patch(url, json={"favorite": True})).json(),
                     (await client.post(url + "/complete", json={})).json()):
            self.assertEqual(item["noteState"], "done")
            self.assertEqual(item["abstract"], "Original abstract.")
            self.assertEqual(item["noteAbstract"], "小记的中文摘要")
            self.assertEqual(item["citationCount"], 127)
        request = {"since": None, "botId": "bot", "includeCitations": True}
        result = await client.post("/_yy/papers/request/" + uid, headers=self.auth, json=request)
        self.assertEqual(result.json(), {"noteState": "done", "citationCount": 127})
        self.assertEqual((await client.get("/_yy/papers", headers=self.auth)).json(), events)

    async def test_remove_old_citation_check_atomically_without_replacing_paper_records(self):
        old = (await self.upload("done.pdf"))["id"]
        active = (await self.upload("running.pdf"))["id"]
        database = self.root / "library.sqlite3"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("ALTER TABLE paper_processing DROP COLUMN citation_count")
            db.execute("ALTER TABLE paper_processing ADD COLUMN citation_count INTEGER "
                       "CHECK (citation_count BETWEEN 1 AND 6)")
            db.execute("""UPDATE paper_processing SET inspected=1, note_state='done',
                          note_abstract='原有摘要', manual_bot='bot', citation_count=6 WHERE paper_id=?""", (old,))
            db.execute("UPDATE paper_processing SET note_state='running' WHERE paper_id=?", (active,))
            before = db.execute("SELECT * FROM paper_processing ORDER BY paper_id").fetchall()
            outbox = db.execute("SELECT * FROM paper_outbox ORDER BY seq").fetchall()
            # Interrupt the copy after the schema change. The whole upgrade
            # must roll back and the next ordinary startup must be able to retry.
            db.execute("""CREATE TRIGGER interrupt_copy BEFORE UPDATE ON paper_processing
                          BEGIN SELECT RAISE(ABORT,'simulated interruption'); END""")
        with self.assertRaises(HTTPException):
            self.start()
        with closing(sqlite3.connect(database)) as db, db:
            self.assertEqual(db.execute("SELECT * FROM paper_processing ORDER BY paper_id").fetchall(), before)
            self.assertIn("BETWEEN 1 AND 6",
                          db.execute("SELECT sql FROM sqlite_master WHERE name='paper_processing'").fetchone()[0])
            db.execute("DROP TRIGGER interrupt_copy")

        client = self.start()
        with closing(sqlite3.connect(database)) as db, db:
            self.assertEqual(db.execute("SELECT * FROM paper_processing ORDER BY paper_id").fetchall(), before)
            self.assertEqual(db.execute("SELECT * FROM paper_outbox ORDER BY seq").fetchall(), outbox)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            for invalid in (0, -1, 1.5, "not-a-count"):
                with self.assertRaises(sqlite3.IntegrityError):
                    db.execute("UPDATE paper_processing SET citation_count=? WHERE paper_id=?", (invalid, active))
            version = db.execute("PRAGMA schema_version").fetchone()
        journal = (await client.get("/_yy/papers", headers=self.auth)).json()
        source = "/_yy/papers/" + journal["libraryId"] + "/2"
        result = await client.post(source, headers=self.auth,
                                   json={"paperId": active, "abstract": "新摘要", "citationCount": 7})
        self.assertEqual(result.status_code, 200, result.text)
        client = self.start()
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute("PRAGMA schema_version").fetchone(), version)
        items = {item["id"]: item for item in (await client.get("/api/read/items")).json()}
        self.assertEqual((items[old]["noteAbstract"], items[old]["citationCount"]), ("原有摘要", 6))
        self.assertEqual((items[active]["noteState"], items[active]["citationCount"]), ("done", 7))

    async def test_citations_only_after_explicit_request_preserves_summaries_and_retires_old_event(self):
        uid = (await self.upload())["id"]
        # Simulate an existing database, including the original import event and
        # both summaries. Startup must add columns without scheduling paid work.
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("ALTER TABLE paper_outbox DROP COLUMN citations_only")
            db.execute("ALTER TABLE paper_processing DROP COLUMN citation_count")
            db.execute("UPDATE items SET abstract='Original abstract.' WHERE id=?", (uid,))
            db.execute("""UPDATE paper_processing SET note_state='done', note_abstract='已有中文摘要',
                          manual_bot='retired-bot' WHERE paper_id=?""", (uid,))
        db.close()
        client = self.start()
        url = "/api/read/items/" + uid + "/metadata"
        submit = "/_yy/papers/request/" + uid
        subscriber = {"since": None, "botId": "bot"}
        explicit = {**subscriber, "includeCitations": True}

        async def post(path, body, status=200):
            result = await client.post(path, headers=self.auth, json=body)
            self.assertEqual(result.status_code, status, result.text)
            return result.json()

        async def journal():
            return (await client.get("/_yy/papers", headers=self.auth)).json()

        old = await journal()
        self.assertEqual(old["latest"], 1)
        original = (await client.get(url)).json()
        self.assertIsNone(original["citationCount"])
        self.assertEqual((original["noteState"], original["abstract"], original["noteAbstract"]),
                         ("done", "Original abstract.", "已有中文摘要"))
        first = "/_yy/papers/" + old["libraryId"] + "/1"
        self.assertTrue((await client.get(first, headers=self.auth)).json()["completed"])
        pull = "/_yy/papers/backfill/next"
        await post(pull, explicit, 422)
        self.assertEqual(await post(pull, {**subscriber, "since": 2**53 - 1}), {"queued": False})
        self.assertEqual(await post(submit, subscriber), {"noteState": "done"})
        self.assertEqual(await post(submit, {**subscriber, "includeCitations": False}), {"noteState": "done"})
        await post(submit, {**subscriber, "includeCitations": 1}, 422)
        self.assertEqual(await journal(), old)

        queued = await asyncio.gather(post(submit, explicit), post(submit, explicit))
        self.assertEqual(queued, [{"noteState": "waiting"}] * 2)
        current = await journal()
        event, = current["events"]
        self.assertEqual((event["seq"], event["paperId"], event["botId"], event["manual"]), (2, uid, "bot", True))
        await post(submit, {**explicit, "botId": "other"}, 409)
        self.assertEqual(await post(submit, {**explicit, "since": 2**53 - 1}), {"noteState": "waiting"})
        self.assertEqual(await journal(), current)
        client = self.start()
        source = "/_yy/papers/" + current["libraryId"] + "/2"
        paper = (await client.get(source, headers=self.auth)).json()
        self.assertTrue(paper["citationsOnly"])
        self.assertFalse(paper.get("completed"))
        self.assertEqual((await client.get(first, headers=self.auth)).status_code, 404)
        for state in ("running", "blocked"):
            await post(source + "/progress", {"paperId": uid, "state": state})
            self.assertEqual(await post(submit, explicit), {"noteState": state})
            await post(first, {"paperId": uid, "citationCount": 6}, 404)
            await post(first + "/progress", {"paperId": uid, "state": "done"}, 404)
            await post(source + "/progress", {"paperId": uid, "state": "done"}, 409)
            await post(source, {"paperId": uid, "abstract": "无证据"}, 422)
            self.assertEqual((await client.get(url)).json(), {**original, "noteState": state})
            self.assertEqual(await journal(), current)
        result = await post(source, {"paperId": uid, "citationCount": 1,
                                     "abstract": "不应替换", "author": "不应补写"})
        self.assertEqual(result, {"paperId": uid, "updated": ["citationCount"]})
        self.assertEqual((await post(source, {"paperId": uid, "citationCount": 6}))["updated"], [])
        await post(source + "/progress", {"paperId": uid, "state": "done"})
        self.assertEqual((await client.get(url)).json(), {**original, "citationCount": 1})
        self.assertEqual(await post(submit, explicit), {"noteState": "done", "citationCount": 1})
        self.assertEqual(await journal(), current)

    async def test_auto_citations_requires_consent_handles_manual_summary_and_deduplicates(self):
        uid = (await self.upload())["id"]
        with closing(sqlite3.connect(self.root / "library.sqlite3")) as db, db:
            db.execute("ALTER TABLE paper_backfill DROP COLUMN include_citations")
            db.execute("INSERT INTO paper_backfill(singleton, bot_id) VALUES(1, 'bot')")
            db.execute("UPDATE items SET abstract='Original abstract.' WHERE id=?", (uid,))
            db.execute("""UPDATE paper_processing SET note_state='done', note_abstract='已有中文摘要',
                          manual_bot='previous' WHERE paper_id=?""", (uid,))
        client = self.start()
        url = "/_yy/papers/backfill"
        subscriber = {"botId": "bot", "since": None}
        on = {"enabled": True, "botId": "bot"}

        async def post(path, body):
            response = await client.post(path, headers=self.auth, json=body)
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        async def pull(**changes):
            return (await post(url + "/next", {**subscriber, **changes}))["queued"]

        async def metadata():
            return (await client.get("/api/read/items/" + uid + "/metadata")).json()

        before = await metadata()
        self.assertEqual((await client.get(url, headers=self.auth)).json(), {**on, "needsCitationConsent": True})
        self.assertFalse(await pull())
        await post(url, on)
        client = self.start()
        self.assertEqual((await client.get(url, headers=self.auth)).json(), on)
        self.assertFalse(await pull(botId="other"))
        self.assertEqual(sorted(await asyncio.gather(pull(), pull())), [False, True])
        self.assertEqual(await metadata(), {**before, "noteState": "waiting"})
        manual = "/_yy/papers/request/" + uid
        self.assertEqual(await post(manual, {**subscriber, "includeCitations": True}), {"noteState": "waiting"})
        page = (await client.get("/_yy/papers", headers=self.auth)).json()
        event, = page["events"]
        self.assertEqual((event["seq"], event["botId"], event["paperId"]), (2, "bot", uid))
        source = "/_yy/papers/" + page["libraryId"] + "/2"
        self.assertTrue((await client.get(source, headers=self.auth)).json()["citationsOnly"])
        for state in ("running", "blocked"):
            await post(source + "/progress", {"paperId": uid, "state": state})
            self.assertFalse(await pull())
        await post(source, {"paperId": uid, "citationCount": 8, "abstract": "不能覆盖原摘要"})
        self.assertEqual(await metadata(), {**before, "citationCount": 8})
        self.assertFalse(await pull())
        self.assertEqual((await client.get("/_yy/papers", headers=self.auth)).json(), page)

    async def test_manual_event_for_pre_subscription_upload_and_terminal_state(self):
        doc = await self.upload()
        uid, c = doc["id"], self.client
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("UPDATE paper_outbox SET created='2020-01-01T00:00:00.000Z'")
        db.close()
        request = "/_yy/papers/request/" + uid
        subscriber = {"since": 1704067200000, "botId": "test-bot"}
        self.assertEqual((await c.post(request, json=subscriber)).status_code, 403)
        for _ in range(2):
            queued = await c.post(request, json=subscriber, headers=self.auth)
            self.assertEqual(queued.json(), {"noteState": "waiting"})
        journal = (await c.get("/_yy/papers", headers=self.auth)).json()
        event, = journal["events"]
        self.assertEqual((event["seq"], event["botId"], event["manual"]), (2, "test-bot", True))
        progress = "/_yy/papers/" + journal["libraryId"] + "/2/progress"
        for state in ["running", "blocked", "done", "waiting"]:
            res = await c.post(progress, headers=self.auth, json={"paperId": uid, "state": state})
            self.assertEqual(res.status_code, 200)
            current = (await c.get("/api/read/items/" + uid + "/metadata")).json()
            self.assertEqual(current["noteState"], "done" if state == "waiting" else state)
        self.assertEqual((await c.post(request, json=subscriber, headers=self.auth)).json(), {"noteState": "done"})
        self.assertNotIn("test-bot", (await c.get("/api/read/items")).text)

    async def test_auto_backfill_is_private_persisted_opt_in_and_pulls_one_at_a_time(self):
        first = (await self.upload("first.pdf"))["id"]
        second = (await self.upload("second.pdf"))["id"]
        fresh = (await self.upload("fresh.pdf"))["id"]
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            # Missing legacy event, import before the subscription, import at its boundary.
            db.execute("DELETE FROM paper_outbox WHERE paper_id=?", (first,))
            db.execute("UPDATE items SET abstract='English abstract' WHERE id=?", (first,))
            db.execute("UPDATE paper_outbox SET created='2023-12-31T23:59:59.999Z' WHERE paper_id=?", (second,))
            db.execute("UPDATE paper_outbox SET created='2024-01-01T00:00:00.000Z' WHERE paper_id=?", (fresh,))
        db.close()
        url = "/_yy/papers/backfill"
        on = {"enabled": True, "botId": "my-bot"}
        off = {"enabled": False, "botId": None}
        body = {"since": 1704067200000, "botId": "my-bot"}
        client = self.client
        self.assertEqual((await client.get(url)).status_code, 403)
        self.assertEqual((await client.post(url, json=on)).status_code, 403)
        self.assertEqual((await client.post(url + "/next", json=body)).status_code, 403)
        self.assertEqual((await client.get(url, headers=self.auth)).json(), off)
        for invalid in [dict(on, enabled="true"), dict(on, botId=None), dict(on, botId=" "), dict(on, path="x")]:
            self.assertEqual((await client.post(url, headers=self.auth, json=invalid)).status_code, 422)

        async def pull(expected, **overrides):
            result = await client.post(url + "/next", headers=self.auth, json={**body, **overrides})
            self.assertEqual(result.json(), {"queued": expected})

        await pull(False)
        self.assertEqual((await client.post(url, headers=self.auth, json=on)).json(), on)
        client = self.start()
        self.assertEqual((await client.get(url, headers=self.auth)).json(), on)
        await pull(False, botId="replacement")
        await pull(True)
        journal = (await client.get("/_yy/papers?after=3", headers=self.auth)).json()
        self.assertEqual([r["paperId"] for r in journal["events"]], [first])
        record = (await client.get("/api/read/items/" + first + "/metadata")).json()
        self.assertEqual((record["noteState"], record["abstract"]), ("waiting", "English abstract"))
        self.assertEqual((await client.post(url, headers=self.auth, json=off)).json(), off)
        await pull(False)
        await client.post(url, headers=self.auth, json=on)
        await pull(False, since=None)
        await pull(True)
        await pull(False)
        events = (await client.get("/_yy/papers", headers=self.auth)).json()["events"]
        self.assertEqual([(r["seq"], r["paperId"], r.get("botId")) for r in events],
                         [(3, fresh, None), (4, first, "my-bot"), (5, second, "my-bot")])
        self.assertNotIn("my-bot", (await client.get("/api/read/items")).text)

    async def test_backfill_skips_invalid_sources_trash_and_reserved_papers(self):
        client = self.client
        ids = {}
        for name in ["missing", "linked", "trashed", "manual", "waiting", "running", "blocked", "done", "ready"]:
            ids[name] = (await self.upload(name + ".pdf"))["id"]
        files = self.root / "files"
        (files / (ids["missing"] + ".pdf")).unlink()
        os.link(files / (ids["linked"] + ".pdf"), self.root / "other.pdf")
        await client.patch("/api/read/items/" + ids["trashed"], json={"deleted": True})
        with sqlite3.connect(self.root / "library.sqlite3") as db:
            db.execute("DELETE FROM paper_outbox")
            db.execute("UPDATE paper_processing SET manual_bot='prior' WHERE paper_id=?", (ids["manual"],))
            for state in ("waiting", "running", "blocked", "done"):
                db.execute("UPDATE paper_processing SET note_state=? WHERE paper_id=?", (state, ids[state]))
            db.execute("UPDATE paper_processing SET citation_count=8 WHERE paper_id=?", (ids["done"],))
        db.close()
        url = "/_yy/papers/backfill"
        await client.post(url, headers=self.auth, json={"enabled": True, "botId": "my-bot"})
        body = {"since": None, "botId": "my-bot"}
        responses = await asyncio.gather(*[
            client.post(url + "/next", headers=self.auth, json=body) for _ in range(2)])
        self.assertEqual(sorted(res.json()["queued"] for res in responses), [False, True])
        events = (await client.get("/_yy/papers", headers=self.auth)).json()["events"]
        self.assertEqual([r["paperId"] for r in events], [ids["ready"]])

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
