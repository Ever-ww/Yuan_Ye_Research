"""Worker diagnostics use no real vault, user configuration or network."""

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/src"))
from yy import diagnostics as diag


class Diagnostics(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        env = patch.dict(os.environ, YY_LOG_DIR=tmp.name, YY_LOG_LEVEL="debug")
        env.start()
        self.addCleanup(env.stop)

    def records(self, service="read"):
        path = self.folder / f"{service}-{os.getpid()}.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    async def test_orca_verification_and_command_have_separate_diagnostics(self):
        from yy import orca_bridge
        runtime = dict(launcher=r"C:\private\orca.exe", node=r"C:\private\node.exe")
        replies = [(0, json.dumps(runtime), ""), (0, '{"error":"transport","value":"private-reply"}', "private-output")]
        with diag.worker_logging("read"), patch.dict(os.environ, SystemRoot="C:\\Windows"), \
                patch.object(orca_bridge.sys, "platform", "win32"), patch.object(orca_bridge, "_run", side_effect=replies):
            code, result = await orca_bridge.invoke("read/orca-bot.cjs", "translate", {"text": "private-input"}, timeout=52)
            self.assertEqual((code, result["error"]), (0, "transport"))
        records = self.records()
        self.assertIn("orca.verify.done", [row["event"] for row in records])
        failure = next(row for row in records if row["event"] == "orca.command.rejected")
        self.assertEqual((failure["operation"], failure["reason"]), ("translate", "transport"))
        self.assertNotIn("private", json.dumps(records))

    async def request(self, app, rid=b"invalid", service="read", path="/share/private-token"):
        output = []
        scope = dict(type="http", method="POST", path=path, query_string=b"secret=private-id",
                     headers=[(b"authorization", b"private-key"), (b"x-yy-request-id", rid)])
        events = iter([{"type": "http.request", "body": b"private-input"}, {"type": "http.disconnect"}])

        async def receive():
            return next(events)

        async def send(message):
            output.append(message)

        await diag.RequestDiagnostics(service, app)(scope, receive, send)
        return output

    async def test_concurrent_requests_stream_counts_and_sanitized_business_events(self):
        async def app(scope, receive, send):
            scope["route"] = SimpleNamespace(path_format="/share/{token}")
            await receive()
            await send({"type": "http.response.start", "status": 200,
                        "headers": [(b"set-cookie", b"private-cookie")]})
            with diag.span("note", "notes.read", count=7, token=123456,
                           reason="private-reason", sizeBytes="private-content") as fields:
                await asyncio.sleep(0)
                fields["ok"] = True
                await asyncio.to_thread(diag.log_event, "note", "notes.step", status=200, provider="orca")
            await send({"type": "http.response.body", "body": b"private-output", "more_body": True})
            await send({"type": "http.response.body", "body": b"ok"})

        with diag.worker_logging("note"):
            first, second = await asyncio.gather(self.request(app, b"c"*32, "note"),
                                                 self.request(app, b"private-header", "note"))
            diag.log_event("note", "outside")
        a, b = [dict(r[0]["headers"])[b"x-yy-request-id"].decode() for r in (first, second)]
        self.assertEqual(a, "c" * 32)
        self.assertRegex(b, r"^[0-9a-f]{32}$")
        self.assertNotEqual(a, b)
        self.assertEqual(dict(first[0]["headers"])[b"set-cookie"], b"private-cookie")
        self.assertEqual(second[1]["body"], b"private-output")
        logs = self.records("note")
        self.assertNotIn("private-", json.dumps(logs))
        self.assertTrue(all("token" not in r for r in logs))
        self.assertNotIn("requestId", next(r for r in logs if r["event"] == "outside"))
        for ident in [a, b]:
            records = [r for r in logs if r.get("requestId") == ident]
            self.assertEqual([r["event"] for r in records],
                             ["http.start", "notes.read.start", "notes.step", "notes.read.done", "http.done"])
            self.assertEqual(records[2]["provider"], "orca")
            self.assertTrue(records[3]["ok"])
            http = records[-1]
            self.assertEqual(http["route"], "/share/{token}")
            self.assertEqual((http["bytesIn"], http["bytesOut"], http["chunks"]), (13, 16, 2))
            self.assertTrue(http["complete"])
            self.assertIn("durationMs", http)
            self.assertIn("firstByteMs", http)

    async def test_exception_preserves_request_and_hides_sensitive_arguments(self):
        async def app(scope, receive, send):
            with diag.span("read", "pdf.parse"):
                raise PermissionError(13, "private-error", "/private-file")

        with diag.worker_logging("read"):
            with self.assertRaisesRegex(PermissionError, "private-error"):
                await self.request(app)
        logs = self.records()
        self.assertNotIn("private-", json.dumps(logs))
        error = next(r for r in logs if r["event"] == "http.error")
        self.assertEqual(error["errorType"], "PermissionError")
        self.assertEqual(error["errno"], 13)
        self.assertEqual(error["level"], "error")
        self.assertEqual(error["route"], "<unmatched>")
        self.assertEqual(set(error["frames"][-1]), {"module", "function", "line"})
        self.assertEqual(error["frames"][-1]["function"], "app")
        self.assertEqual(next(r for r in logs if r["event"] == "pdf.parse.error")["requestId"], error["requestId"])

    async def test_disconnect_and_task_cancellation_remain_observable(self):
        async def stream(scope, receive, send):
            await receive()
            await send({"type": "http.response.start", "status": 200})
            await send({"type": "http.response.body", "body": b"partial", "more_body": True})
            await receive()

        async def cancel(scope, receive, send):
            with diag.span("read", "translate"):
                raise asyncio.CancelledError()

        with diag.worker_logging("read"):
            await self.request(stream)
            with self.assertRaises(asyncio.CancelledError):
                await self.request(cancel)
        logs = self.records()
        warnings = [r for r in logs if r["level"] == "warn"]
        self.assertEqual([r["event"] for r in warnings],
                         ["http.disconnected", "translate.cancelled", "http.disconnected"])
        self.assertEqual(warnings[0]["status"], 200)
        self.assertFalse(warnings[0]["complete"])

    async def test_included_router_template_and_failed_upstream_connection(self):
        async def app(scope, receive, send):
            scope["route"] = SimpleNamespace(path_format="/{paper}")
            full = SimpleNamespace(path_format="/api/read/files/{paper}")
            scope["fastapi"] = {"effective_route_context": full}
            raise ConnectionRefusedError("private-endpoint")

        with diag.worker_logging("read"):
            with self.assertRaises(ConnectionRefusedError):
                await self.request(app)
        error = next(r for r in self.records() if r["event"] == "http.error")
        self.assertEqual(error["route"], "/api/read/files/{paper}")
        self.assertNotIn("private-endpoint", json.dumps(error))

    def test_level_storage_failure_and_disabled_logging(self):
        for level in ("off", "error"):
            with patch.dict(os.environ, YY_LOG_LEVEL=level), diag.worker_logging("read"):
                diag.log_event("read", "demo", level="warn")
            self.assertEqual(list(self.folder.iterdir()), [])
        with diag.worker_logging("read"):
            with patch.object(diag._WorkerLog, "handle", side_effect=OSError("disk full")):
                diag.log_event("read", "demo")
        with patch.dict(os.environ, YY_LOG_DIR=str(next(self.folder.iterdir()))), diag.worker_logging("read"):
            with diag.span("read", "demo"):
                pass
        self.assertEqual([r["event"] for r in self.records()], ["worker.start", "worker.stop"])

    def test_rotation_ttl_and_service_boundaries(self):
        for file in ["write-3761000.jsonl.2", "write-host-876.jsonl", "read-876.jsonl", "write-123.jsonl.tmp"]:
            target = self.folder / file
            target.write_text("test")
            os.utime(target, (1, 1))
        with patch.object(diag, "_FILE_BYTES", 300), diag.worker_logging("write"):
            for i in range(60):
                diag.log_event("write", "demo", count=i)
        logs = sorted(self.folder.glob(f"write-{os.getpid()}.jsonl*"))
        self.assertEqual(len(logs), 4)
        for path in logs:
            for line in path.read_text().splitlines():
                self.assertEqual(json.loads(line)["service"], "write")
        self.assertFalse((self.folder / "write-3761000.jsonl.2").exists())
        for file in ("write-host-876.jsonl", "read-876.jsonl", "write-123.jsonl.tmp"):
            self.assertEqual((self.folder / file).read_text(), "test")

    def test_linked_log_files_are_neither_written_nor_pruned(self):
        source = self.folder / "private.txt"
        source.write_text("do not edit")
        os.utime(source, (1, 1))
        live = self.folder / f"skills-{os.getpid()}.jsonl"
        old = self.folder / "skills-7314432.jsonl.1"
        for path in (live, old):
            os.link(source, path)
        with diag.worker_logging("skills"):
            diag.log_event("skills", "demo")
        self.assertEqual(source.read_text(), "do not edit")
        self.assertTrue(live.samefile(source))
        self.assertTrue(old.samefile(source))

    def test_budget_keeps_latest_matching_file(self):
        for i, age in enumerate((1, 2, 3)):
            path = self.folder / f"skills-{20+i}.jsonl.2"
            path.write_bytes(bytes(250))
            stamp = diag.time.time() - age
            os.utime(path, (stamp, stamp))
        with patch.object(diag, "_BUDGET", diag._FILE_BYTES + 300), diag.worker_logging("skills"):
            pass
        self.assertEqual([p.name for p in self.folder.glob("*.2")], ["skills-20.jsonl.2"])
