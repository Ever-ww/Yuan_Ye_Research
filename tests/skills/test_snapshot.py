"""Exercise real SQLite transactions and HTTP boundaries without touching any live account."""
import gzip
import hashlib
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Event
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend' / 'src'))
from skills import github, snapshot
from skills.catalog import Catalog, Settings, Sync
from yy.skill_sources import Source, fingerprint


def feed(day=1, name="test/figures", path="chart/SKILL.md", desc="", commit="c", title="Diagram"):
    stamp = f"2026-01-{day:02d}T10:00:00Z"
    repo = dict(repo=name, branch="main", commit=commit*40, updatedAt=stamp, stars=2, forks=1, archived=False,
                description="tools", license="MIT", topics=["research"],
                skills=[dict(path=path, name=title, description=desc)])
    # Reopening the same offline edition must reproduce the identical archive,
    # even if the SQLite round-trip crosses a wall-clock second.
    data = gzip.compress(json.dumps(dict(schema=1, generatedAt=stamp, repos=[repo])).encode(), mtime=0)
    meta = dict(schema=1, generatedAt=stamp, count=1, sha256=hashlib.sha256(data).hexdigest(), bytes=len(data))
    return json.dumps(meta).encode(), data


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.catalog = Catalog(self.root)
        self.index = self.catalog.index
        self.addCleanup(self.catalog.close)
        self.catalog.update(Settings(catalogRepo="team/index"))

    def sync(self, *payload):
        with patch.object(snapshot, "fetch", side_effect=payload) as calls:
            self.catalog.run(Sync(shared=True))
            self.catalog.worker.join(5)
            self.assertFalse(self.catalog.busy)
            return self.catalog.status(), calls

    def lookup(self, repo="test/figures"):
        return self.index.search("", "", "", [repo], "stars", 1, 12)["items"]

    def reopen_with_bundle(self, source, day, *, profile=None):
        bundle = self.root / "bundle"
        bundle.mkdir(exist_ok=True)
        info, data = feed(day, desc=f"edition {day}", commit=str(day))
        (bundle / "source.txt").write_text(source, encoding="utf-8")
        (bundle / "manifest.json").write_bytes(info)
        (bundle / "catalog.json.gz").write_bytes(data)
        with patch.dict(os.environ, YY_SKILLS_CATALOG_REPO=""), patch.object(github, "get") as get:
            loaded = Catalog(profile or self.root, bundle=bundle)
            self.addCleanup(loaded.close)
            self.assertFalse(loaded.status()["errors"])
            self.assertFalse(get.called)
            return loaded

    def test_offline_upgrade_installs_newer_same_source_once(self):
        self.catalog.update(Settings(catalogAuto=False))
        self.reopen_with_bundle("team/index", 1)
        self.assertEqual(self.lookup()[0]["description"], "edition 1")
        loaded = self.reopen_with_bundle("TEAM/index", 2)
        self.assertEqual(loaded.public_config()["catalogUpdatedAt"], "2026-01-02T10:00:00Z")
        self.assertEqual(loaded.settings()["catalogRepo"], "team/index")
        self.assertFalse(loaded.settings()["catalogAuto"])
        with patch.object(snapshot, "apply") as apply:
            self.reopen_with_bundle("TEAM/index", 2)
            self.reopen_with_bundle("team/index", 1)
            apply.assert_not_called()
        self.assertEqual(self.index.pref("snapshot")["generatedAt"], "2026-01-02T10:00:00Z")
        self.assertEqual(self.lookup()[0]["description"], "edition 2")

    def test_legacy_profile_gets_counts_from_identical_offline_bundle_once(self):
        self.reopen_with_bundle("team/index", 1)
        old = self.index.pref("snapshot")
        for key in ("packages", "described"):
            old.pop(key)
        self.index.save("snapshot", old)
        with patch.object(snapshot, "unpack", wraps=snapshot.unpack) as unpack, patch.object(snapshot, "apply") as apply:
            loaded = self.reopen_with_bundle("team/index", 1)
            self.assertEqual(loaded.public_config()["catalogPackages"], 1)
            self.assertEqual(loaded.public_config()["catalogDescribed"], 1)
            self.assertIsNone(loaded.public_config()["catalogPending"])
            self.reopen_with_bundle("team/index", 1)
            unpack.assert_called_once()
            apply.assert_not_called()

    def test_offline_upgrade_without_configured_remote(self):
        work = self.root / "offline"
        self.reopen_with_bundle("team/index", 1, profile=work)
        loaded = self.reopen_with_bundle("team/index", 2, profile=work)
        self.assertEqual(loaded.settings()["catalogRepo"], "")
        self.assertEqual(loaded.public_config()["catalogUpdatedAt"], "2026-01-02T10:00:00Z")

    def test_offline_upgrade_respects_snapshot_source_and_pending_repository_change(self):
        self.reopen_with_bundle("team/index", 1)
        self.catalog.update(Settings(catalogRepo="custom/index"))
        with patch.object(snapshot, "apply") as apply:
            self.reopen_with_bundle("team/index", 2)
            self.reopen_with_bundle("custom/index", 3)
            apply.assert_not_called()
        self.assertEqual(self.lookup()[0]["description"], "edition 1")
        self.assertEqual(self.index.pref("snapshot")["repo"], "team/index")

    def test_feed_without_identified_license_forgets_old_public_text(self):
        self.sync(*feed(1, desc="old description"))
        info, data = feed(2, desc="private phrase")
        payload = json.loads(gzip.decompress(data))
        payload["repos"][0]["license"] = "NOASSERTION"
        data = gzip.compress(json.dumps(payload).encode(), mtime=0)
        info = dict(json.loads(info), bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), described=1)
        status, _ = self.sync(json.dumps(info).encode(), data)
        self.assertFalse(status["errors"])
        record = self.lookup()[0]
        self.assertEqual((record["description"], record["repoDescription"], record["license"]), ("", "", ""))
        self.assertEqual(self.index.pref("snapshot")["visible"]["described"], 0)

    def test_restricted_metadata_is_bound_to_its_commit(self):
        def edition(day, commit="c", **proof):
            info, data = feed(day, desc="unpublished", commit=commit)
            payload = json.loads(gzip.decompress(data))
            payload["repos"][0].update(proof)
            data = gzip.compress(json.dumps(payload).encode(), mtime=0)
            info = dict(json.loads(info), bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), described=1)
            return self.sync(json.dumps(info).encode(), data)[0]
        self.assertFalse(edition(1, license="CC BY-NC 4.0", licenseStatus="identified", licensePath="LICENSE")["errors"])
        record = self.lookup()[0]
        self.assertEqual((record["description"], record["repoDescription"], record["license"]), ("", "", "CC-BY-NC-4.0"))
        self.assertFalse(edition(2, license="OTHER")["errors"])
        self.assertEqual(self.lookup()[0]["licensePath"], "LICENSE")
        self.assertTrue(edition(3, license="MIT", licensePath="../LICENSE")["errors"])
        self.assertEqual(self.lookup()[0]["license"], "CC-BY-NC-4.0")
        self.assertFalse(edition(3, license="MIT")["errors"])
        self.assertEqual((self.lookup()[0]["licenseStatus"], self.lookup()[0]["description"]), ("review", ""))
        self.assertFalse(edition(4, "b", license="OTHER")["errors"])
        self.assertEqual(self.lookup()[0]["licenseStatus"], "unknown")

    def test_offline_bundle_does_not_require_github(self):
        with patch.dict(os.environ, YY_SKILLS_CATALOG_REPO=""), patch.object(github, "get") as get:
            # A first-run offline profile has no saved repository. setUp's
            # profile already opted in to team/index, which starts a worker.
            loaded = Catalog(self.root / "offline", bundle=snapshot.BUNDLE)
            self.addCleanup(loaded.close)
            loaded.tick(datetime.now())
            self.assertIsNone(loaded.worker)
            self.assertGreater(loaded.public_config()["catalogCount"], 7)
            rows = loaded.index.search("", "", "", ["PM-Shawn/tikz-scientific-figures"], "stars", 1, 12)
            self.assertEqual(len(rows["items"]), 1)
            card = loaded.index.search("", "", "", ["Imbad0202/academic-research-skills"], "stars", 1, 12, grouped=True)["items"][0]
            self.assertEqual((card["license"], card["licenseStatus"], card["licensePath"]),
                             ("CC-BY-NC-4.0", "identified", "LICENSE"))
            self.assertFalse(get.called)

    def test_saved_repository_still_syncs_after_reopening_with_offline_defaults(self):
        with patch.dict(os.environ, YY_SKILLS_CATALOG_REPO=""), patch.object(github, "get") as get:
            loaded = Catalog(self.root, bundle=snapshot.BUNDLE)
            self.addCleanup(loaded.close)
            self.assertFalse(get.called)
            get.return_value = (snapshot.BUNDLE / "manifest.json").read_bytes()
            loaded.tick(datetime.now())
            loaded.worker.join(5)
            self.assertFalse(loaded.busy)
            self.assertEqual(loaded.status()["errors"], [])
            get.assert_called_once_with("team/index/main/data/manifest.json", raw=True, limit=4096)

    def test_untrusted_feed_bounds_and_preserve_previous_after_failure(self):
        self.assertFalse(self.sync(*feed())[0]["errors"])
        for value in ("../x", "user/..", "https://example.org", "org/skill?x"):
            with self.assertRaises(ValidationError):
                Settings(catalogRepo=value)
        for bad in (feed(2, path="../SKILL.md"), feed(2, name="org/.."), feed(2, commit="g"),
                    (feed(2)[0], b"bad"), (b"invalid json",)):
            self.assertTrue(self.sync(*bad)[0]["errors"])
            self.assertEqual(len(self.lookup()), 1)
            self.assertEqual(self.catalog.public_config()["catalogUpdatedAt"], "2026-01-01T10:00:00Z")
        info, data = feed(2)
        with patch.object(snapshot, "MAX_EXPANDED", 5), self.assertRaises(HTTPException):
            snapshot.unpack(snapshot.manifest(info), data)
        cancel = Event()
        cancel.set()
        with self.assertRaises(HTTPException):
            snapshot.apply(self.index, snapshot.manifest(info), data, cancel)
        self.assertEqual(len(self.lookup()), 1)

    def test_incremental_merge_retains_local_and_enriches_missing_descriptions(self):
        self.sync(*feed())
        self.assertFalse(self.sync(*feed(2, desc="Academic writing"))[0]["errors"])
        self.assertEqual(self.lookup()[0]["description"], "Academic writing")
        with self.index.db() as db:
            db.execute("UPDATE repos SET meta=json_set(meta,'$.local',json('true')) WHERE repo='test/figures'")
        self.sync(*feed(3, name="demo/more"))
        self.assertEqual(len(self.lookup()), 1)
        self.assertTrue(self.lookup("demo/more"))
        self.sync(*feed(4, name="demo/latest"))
        self.assertFalse(self.lookup("demo/more"))
        self.assertEqual(len(self.lookup()), 1)
        _, calls = self.sync(feed(1)[0])
        self.assertEqual(calls.call_count, 1)
        self.assertTrue(self.lookup("demo/latest"))

    def test_cache_and_scheduler_skip_download_when_manifest_unchanged(self):
        info, data = feed()
        with patch.object(snapshot, "fetch", side_effect=[info, data]) as fetch:
            self.catalog.tick(datetime.now())
            self.catalog.worker.join(5)
            self.catalog.tick(datetime.now())
            self.assertEqual(fetch.call_count, 2)
            self.assertEqual(self.catalog.public_config()["catalogCount"], 1)
        state, calls = self.sync(info)
        self.assertEqual(calls.call_count, 1)
        self.assertTrue(state["shared"])
        self.assertEqual(state["errors"], [])
        self.assertEqual(self.catalog.public_config()["catalogRepo"], "team/index")
        self.catalog.update(Settings(catalogRepo=""))
        with self.assertRaises(HTTPException):
            self.catalog.run(Sync(shared=True))

    def test_hourly_startup_check_ignores_legacy_schedule_and_does_not_search(self):
        start = datetime(2026, 1, 2, 9, 38, tzinfo=timezone.utc)
        self.index.save("nextCatalogCheck", (start + timedelta(hours=12)).isoformat())
        self.catalog.update(Settings(catalogAuto=False, token="fixture-only"))
        info, data = feed()
        with patch("skills.catalog.now", return_value=start) as clock, \
                patch.object(github, "get", side_effect=[info, data, info]) as get:
            self.catalog.tick(start)
            self.assertIsNone(self.catalog.public_config()["catalogNextCheck"])
            self.assertIsNone(self.catalog.worker)
            self.catalog.update(Settings(catalogAuto=True))
            self.catalog.tick(start)
            self.catalog.worker.join(5)
            self.assertFalse(self.catalog.status()["errors"])
            self.assertEqual(get.call_count, 2)
            self.assertEqual(self.catalog.public_config()["catalogNextCheck"],
                             (start + timedelta(hours=1)).isoformat())
            clock.return_value = start + timedelta(minutes=59)
            self.catalog.tick(clock.return_value)
            self.assertEqual(get.call_count, 2)
            clock.return_value = start + timedelta(hours=1)
            self.catalog.tick(clock.return_value)
            self.catalog.worker.join(5)
            self.assertEqual([c.args for c in get.call_args_list], [
                ("team/index/main/data/manifest.json",), ("team/index/main/data/catalog.json.gz",),
                ("team/index/main/data/manifest.json",)])
            self.assertTrue(all(c.kwargs["raw"] for c in get.call_args_list))

    def test_same_archive_updates_hourly_status_without_reimport_and_never_regresses(self):
        info, data = feed(desc="Diagram generation")
        self.assertFalse(self.sync(info, data)[0]["errors"])
        config = self.catalog.public_config()
        self.assertEqual((config["catalogPackages"], config["catalogDescribed"]), (1, 1))
        self.assertIsNone(config["catalogPending"])
        self.assertIsNone(config["catalogCheckedAt"])
        self.assertIsNone(config["catalogNextRunAt"])
        self.assertEqual(config["catalogStatus"], "unknown")
        metrics = dict(packages=1, described=1, pending=31, checkedAt="2026-01-02T09:40:00Z",
                       nextRunAt="2026-01-02T10:17:00Z", runStatus="ok")
        first = json.dumps({**json.loads(info), **metrics}).encode()
        start = datetime(2026, 1, 2, 9, 45, tzinfo=timezone.utc)
        with patch("skills.catalog.now", return_value=start) as clock, patch.object(snapshot, "apply") as apply:
            state, calls = self.sync(first)
            self.assertFalse(state["errors"])
            self.assertEqual(calls.call_count, 1)
            self.assertEqual(self.catalog.public_config()["catalogStatus"], "ok")
            metrics.update(pending=15, checkedAt="2026-01-02T10:40:00Z",
                           nextRunAt="2026-01-02T11:17:00Z", runStatus="partial")
            second = json.dumps({**json.loads(info), **metrics}).encode()
            clock.return_value = start + timedelta(hours=1)
            for manifest in (second, first, info):
                self.assertFalse(self.sync(manifest)[0]["errors"])
                config = self.catalog.public_config()
                self.assertEqual(config["catalogUpdatedAt"], json.loads(info)["generatedAt"])
                self.assertEqual(config["catalogPending"], 15)
                self.assertEqual(config["catalogCheckedAt"], metrics["checkedAt"])
                self.assertEqual(config["catalogNextRunAt"], metrics["nextRunAt"])
                self.assertEqual(config["catalogStatus"], "partial")
            apply.assert_not_called()
            clock.return_value = start + timedelta(hours=4)
            self.assertEqual(self.catalog.public_config()["catalogStatus"], "stale")
            self.catalog.update(Settings(catalogRepo="other/index"))
            self.assertEqual(self.catalog.public_config()["catalogStatus"], "unknown")
            self.assertIsNone(self.catalog.public_config()["catalogNextRunAt"])

    def test_manifest_metrics_are_validated_and_failures_keep_the_last_catalog(self):
        info, data = feed()
        self.assertFalse(self.sync(info, data)[0]["errors"])
        for bad in ({"packages": 2}, {"packages": 0}, {"described": 1}, {"pending": -1},
                    {"pending": True}, {"described": 1.5}, {"runStatus": "unsupported"},
                    {"checkedAt": "not-a-date"}, {"checkedAt": "2026-01-02Z"},
                    {"nextRunAt": "2025-01-01T12:00:00Z"}):
            with self.subTest(bad=bad):
                state, calls = self.sync(json.dumps({**json.loads(info), **bad}).encode())
                self.assertTrue(state["errors"])
                self.assertEqual(calls.call_count, 1)
                self.assertEqual(self.catalog.public_config()["catalogStatus"], "error")
        info2, data2 = feed(2, desc="Updated")
        self.assertTrue(self.sync(json.dumps({**json.loads(info2), "described": 0}).encode(), data2)[0]["errors"])
        self.assertEqual(self.catalog.public_config()["catalogDescribed"], 0)
        self.assertEqual(self.index.pref("snapshot")["sha256"], json.loads(info)["sha256"])
        self.assertFalse(self.sync(info2, data2)[0]["errors"])
        self.assertEqual(self.catalog.public_config()["catalogDescribed"], 1)
        self.assertEqual(self.catalog.public_config()["catalogStatus"], "unknown")

    def test_failed_check_does_not_loop_and_public_quota_survives_restart(self):
        failed, _ = self.sync(HTTPException(502, "offline"))
        self.assertTrue(failed["errors"])
        with patch.object(snapshot, "fetch") as remote:
            self.catalog.tick(datetime.now())
            remote.assert_not_called()
        throttled, _ = self.sync(github.Throttled({"retry-after": "7200"}))
        self.assertEqual(self.catalog.public_config()["catalogNextCheck"], throttled["nextRetry"])
        # A separate local search must not erase the public sync retry time.
        self.index.save("quota", {})
        loaded = Catalog(self.root)
        self.addCleanup(loaded.close)
        with patch.object(snapshot, "fetch") as remote:
            loaded.tick(datetime.now())
            self.assertIsNone(loaded.worker)
            self.assertEqual(loaded.public_config()["catalogNextCheck"], throttled["nextRetry"])
            self.assertEqual(loaded.public_config()["catalogStatus"], "error")
            remote.assert_not_called()

    def test_same_commit_name_only_enrichment_reclassifies_without_losing_local_details(self):
        self.assertFalse(self.sync(*feed())[0]["errors"])
        self.assertFalse(self.sync(*feed(day=2, title="scientific-plotting"))[0]["errors"])
        self.assertEqual(self.lookup()[0]["category"], "科研绘图")
        with self.index.db() as db:
            db.execute("UPDATE entries SET description='Locally inspected' WHERE repo='test/figures'")
        self.assertFalse(self.sync(*feed(day=3, title="citation", desc="A citation"))[0]["errors"])
        item, = self.lookup()
        self.assertEqual((item["name"], item["description"]), ("scientific-plotting", "Locally inspected"))

    def test_files_are_verified_against_public_revision_then_available_offline(self):
        self.sync(*feed())
        uid = self.lookup()[0]["id"]
        sha = "c"*40
        repo = "test/figures"
        src = Source("https://github.com/"+repo, sha, repo)
        files = {"chart/SKILL.md": b"---\nname: chart\n---", "README.md": b"Read me"}
        src.tree = {k:(fingerprint(v, True),len(v)) for k,v in files.items()}
        with patch.object(github, "public_repo", return_value={}), patch.object(github, "snapshot", return_value=src) as tree, \
                patch.object(github, "get", side_effect=list(files.values())):
            entry = self.index.detail(uid, "")
            tree.assert_called_once_with(repo, sha, "")
            self.assertTrue(entry["version"])
            self.assertEqual(entry["readme"], "Read me")
        with patch.object(github, "get", side_effect=AssertionError("network")):
            self.assertEqual(self.index.detail(uid, "")["readme"], "Read me")

    def test_throttle_then_auth_change_unblocks_shared_sync(self):
        error = github.Throttled({"retry-after":"180"})
        report, _ = self.sync(error)
        self.assertTrue(report["tokenRequired"])
        with self.assertRaises(github.Throttled):
            self.catalog.run(Sync(shared=True))
        self.catalog.update(Settings(token="fake-test-only"))
        self.assertFalse(self.catalog.status()["tokenRequired"])
        report, calls = self.sync(*feed())
        self.assertFalse(report["errors"])
        self.assertEqual(calls.call_args.args[-1], "fake-test-only")
        self.assertNotIn(b"fake-test-only", self.index.path.read_bytes())

    def test_raw_is_anonymous_and_api_fallback_is_bounded(self):
        with patch.object(github, "get", side_effect=[HTTPException(502), b"ok"]) as lookup, \
                patch.object(github, "public_repo") as check:
            self.assertEqual(snapshot.fetch("team/index","manifest.json",4096,"test_only"), b"ok")
            check.assert_called_once_with("team/index", "test_only")
            self.assertEqual(lookup.call_args_list[0].args, ("team/index/main/data/manifest.json",))
            self.assertEqual(lookup.call_args_list[1].args, ("repos/team/index/contents/data/manifest.json","test_only"))
            self.assertEqual(lookup.call_args.kwargs["limit"],4096)
