"""Global and project skills and literal search, with all GitHub responses in memory."""

import hashlib
import io
import json
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
from fastapi import FastAPI, HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from write import projects, search, skills
from yy import skill_sources
from write.assistant_edits import skill_text
from write.store import Store


def bundle(files):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for key, value in files.items():
            archive.writestr(key, value)
    return buffer.getvalue()


def markdown(name="polish", text="Polish only the selected text."):
    return f"---\nname: {name}\ndescription: English\n---\n{text}".encode()


def tree_payload(files):
    rows = []
    for key, value in files.items():
        blob = hashlib.sha1(f"blob {len(value)}\0".encode() + value).hexdigest()
        rows.append(dict(path=key, type="blob", mode="100644", sha=blob, size=len(value)))
    return json.dumps({"tree": rows}).encode()


class ProjectSkills(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        self.data = Path(data.name)
        self.install_app()
        self.first = self.store.create("第一篇", files={
            "main.tex": b"\\documentclass{article}\nTable [A] and [A].\n",
            "chapters/method.tex": "实验 [A]".encode(),
            "references.bib": b"@article{Zhang2026,\n title = {Test}\n}\n@book(FooBar, title={Example})",
            "figure.png": b"image [A]",
            "other.tex": b"\xff [A]",  # Legacy encoding. Never overwrite on a UTF-8 bulk edit.
        })
        self.uid = self.first["id"]
        self.project = "projects/" + self.uid
        self.base = self.project + "/skills"
        self.second = self.store.create("第二篇")
        self.other = "projects/" + self.second["id"] + "/skills"
        self.root = self.store.root(self.uid)
        self.active = self.root / ".agents" / "skills"
        self.private = self.store.private / self.uid
        # Even a failing implementation must never reach a live repository.
        blocker = patch.object(skill_sources, "download", side_effect=AssertionError("unexpected network request"))
        blocker.start()
        self.addCleanup(blocker.stop)

    def install_app(self):
        self.store = Store(self.data)
        app = FastAPI()
        for module in (projects, skills, search):
            app.include_router(module.router(self.store), prefix="/api/write")
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1/api/write/")
        self.addAsyncCleanup(self.http.aclose)

    async def post(self, action, payload, status=200):
        response = await self.http.post(action, json=payload)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    async def upload(self, content, filename="SKILL.md", status=200):
        result = await self.http.post("skills/upload", files={"file": (filename, content)})
        self.assertEqual(result.status_code, status, result.text)
        return result.json()

    async def prepared(self, data):
        result = await self.upload(data)
        selection = dict(token=result["token"], path="SKILL.md")
        preview = await self.post("skills/preview", selection)
        return {**selection, "version": preview["version"]}

    async def global_install(self, data):
        uploaded = await self.http.post("skills/upload", files={"file": ("SKILL.md", data)})
        self.assertEqual(uploaded.status_code, 200)
        selection = {"token": uploaded.json()["token"], "path": "SKILL.md"}
        info = await self.post("skills/preview", selection)
        ref = {"name": info["name"], "version": info["version"]}
        result = await self.post("skills/install", {**selection, "version": ref["version"]})
        self.assertEqual(result, {"name": ref["name"]})
        return ref

    async def usage(self):
        with patch.object(skills, "collect_legacy", side_effect=AssertionError("not a library refresh")):
            response = await self.http.get("skills/projects")
        self.assertEqual(response.status_code, 200, response.text)
        return {item["id"]: item for item in response.json()["projects"]}

    async def test_project_skill_status_is_scoped_read_only_and_excludes_disabled_and_trash(self):
        self.store.create("分类", kind="folder")
        a = await self.global_install(markdown())
        b = await self.global_install(markdown(text="Another version"))
        self.assertTrue(all(not p["skills"] and p["available"] for p in (await self.usage()).values()))
        await self.post(self.base + "/reuse", a)
        await self.post(self.other + "/reuse", b)
        before = self.store.items()
        self.assertEqual(await self.usage(), {
            self.uid: dict(id=self.uid, name="第一篇", available=True, skills=[dict(a, available=True)]),
            self.second["id"]: dict(id=self.second["id"], name="第二篇", available=True, skills=[dict(b, available=True)]),
        })
        self.assertEqual(self.store.items(), before)
        await self.post(self.base + "/manage", dict(a, action="disable"))
        self.store.update(self.second["id"], {"deleted": True})
        self.assertEqual(await self.usage(), {self.uid: dict(id=self.uid, name="第一篇", available=True, skills=[])})

    async def test_project_skill_status_isolates_corruption_and_reports_changed_instructions(self):
        a = await self.global_install(markdown())
        for route in (self.base, self.other):
            await self.post(route + "/reuse", a)
        raw = self.active / "polish/SKILL.md"
        raw.write_bytes(b"Local edits")
        (self.private / "skills/bad.json").write_text("invalid")
        for _ in range(2):
            projects = await self.usage()
            self.assertFalse(projects[self.uid]["available"])
            self.assertEqual(projects[self.uid]["skills"], [dict(a, available=False)])
            self.assertEqual(projects[self.second["id"]]["skills"], [dict(a, available=True)])
            self.assertTrue(projects[self.second["id"]]["available"])
            raw.unlink(missing_ok=True)

    async def test_project_skill_status_blocks_pending_recovery_and_large_instruction_sets(self):
        for name in ("first", "second"):
            version = await self.global_install(markdown(name, "x"*66000))
            await self.post(self.base + "/reuse", version)
        projects = await self.usage()
        self.assertFalse(projects[self.uid]["available"])
        self.assertEqual(len(projects[self.uid]["skills"]), 2)
        (self.store.journal / self.uid).mkdir()
        projects = await self.usage()
        self.assertFalse(projects[self.uid]["available"])
        self.assertEqual(projects[self.uid]["skills"], [])
        self.assertTrue(projects[self.second["id"]]["available"])

    async def test_read_only_files_for_global_preflight(self):
        raw = bundle({
            "paper/SKILL.md": markdown(),
            "paper/scripts/tool.py": b"raise AssertionError('never run this')",
            "paper/image.png": b"\x00binary",
            "paper/huge.txt": b"x" * (768 * 1024 + 1),
            "paper/nested/SKILL.md": markdown("nested"),
            "paper/nested/script.py": b"not part of the parent",
        })
        source = await self.http.post("skills/upload", files={"file": ("paper.zip", raw)})
        item = dict(token=source.json()["token"], path="paper/SKILL.md")
        result = await self.post("skills/file", dict(item, file="scripts/tool.py"))
        self.assertFalse(result["binary"])
        self.assertEqual(result["text"], "raise AssertionError('never run this')")
        image = await self.post("skills/file", dict(item, file="image.png"))
        self.assertTrue(image["binary"])
        self.assertFalse(image["text"])
        for file in ("../SKILL.md", "nested/script.py", "huge.txt", "missing"):
            await self.post("skills/file", dict(item, file=file), 422)
        private = await self.upload(markdown())
        await self.post("skills/file", {**item, "token": private["token"], "file": "SKILL.md"}, 422)
        await self.post("skills/file", {**item, "token": "unknown", "file": "SKILL.md"}, 409)
        self.assertEqual((await self.http.get("skills")).json(), [])
        self.assertFalse(self.active.exists())

    async def test_global_import_without_project_and_restart(self):
        for project in (self.uid, self.second["id"]):
            self.store.update(project, {"deleted": True})
            self.store.purge(project)
        self.assertEqual((await self.http.get("skills")).json(), [])
        old = await self.global_install(markdown())
        new = await self.global_install(markdown(text="Version 2"))
        self.assertEqual(await self.global_install(markdown()), old)
        self.install_app()
        catalog = (await self.http.get("skills")).json()
        self.assertEqual([item["version"] for item in catalog], [new["version"], old["version"]])
        self.assertTrue(all("enabled" not in item for item in catalog))
        self.assertEqual(self.store.items(), [])
        self.assertEqual(list(self.store.work.iterdir()), [])
        project = self.store.create("next")
        target = f"projects/{project['id']}/skills"
        self.assertEqual((await self.http.get(target)).json(), [])
        self.assertEqual((await self.http.get("skills")).json(), catalog)
        await self.post(target + "/reuse", old)
        self.assertTrue((await self.http.get(target)).json()[0]["enabled"])
        self.assertEqual(self.store.project(project["id"]), project)

    async def test_project_routes_cannot_import_skills(self):
        choice = await self.prepared(markdown())
        for path in ("preview", "install", "github"):
            await self.post(self.base + "/" + path, choice, 404)
        response = await self.http.post(self.base + "/upload", files={"file": ("SKILL.md", markdown())})
        self.assertEqual(response.status_code, 404)
        self.assertEqual((await self.http.get(self.base + "/library")).status_code, 404)
        self.assertEqual((await self.http.get("skills")).json(), [])
        self.assertFalse(self.active.exists())

    async def test_global_github_import_selected_only_and_project_isolation(self):
        files = {"plot/SKILL.md": markdown("plot"), "plot/data/example.csv": b"a,b,c",
                 "other/SKILL.md": markdown("unused")}
        archive = bundle({"repo-main/" + key: raw for key, raw in files.items()})
        with patch.object(skill_sources, "download", side_effect=[
                tree_payload(files), files["plot/SKILL.md"], files["plot/SKILL.md"], archive]):
            source = await self.post("skills/github", {"url": "https://github.com/example/research"})
            choice = {"path": "plot/SKILL.md", "token": source["token"]}
            preview = await self.post("skills/preview", choice)
            selected = {**choice, "version": preview["version"]}
            await self.post("skills/install", selected)
        self.assertEqual((await self.http.get("skills")).json(),
                         [dict(preview, instructionBytes=len(files["plot/SKILL.md"]))])
        self.assertFalse(self.active.exists())
        self.assertEqual((await self.http.get(self.base)).json(), [])
        self.assertEqual((await self.http.get(self.other)).json(), [])
        self.assertEqual(self.store.project(self.uid), self.first)
        ref = {"name": "plot", "version": preview["version"]}
        await self.post(self.base + "/reuse", ref)
        self.assertEqual((self.active / "plot/data/example.csv").read_bytes(), b"a,b,c")
        self.assertEqual((await self.http.get(self.other)).json(), [])

    async def test_global_uninstall_blocks_active_and_trashed_then_cleans_only_matching_disabled(self):
        first = await self.global_install(markdown())
        second = await self.global_install(markdown(text="different"))
        for project in (self.base, self.other):
            await self.post(project + "/reuse", first)
        await self.post(self.base + "/manage", {**first, "action": "disable"})
        disabled = self.private / "disabled-skills/polish/SKILL.md"
        other_active = self.store.root(self.second["id"]) / ".agents/skills/polish/SKILL.md"
        blocked = await self.post("skills/remove", first, 409)
        self.assertIn("第二篇", blocked["detail"])
        self.assertEqual(other_active.read_bytes(), markdown())
        self.assertEqual(disabled.read_bytes(), markdown())
        self.store.update(self.uid, {"deleted": True})
        await self.post(self.other + "/reuse", {**second, "replace": first["version"]})
        blocked = await self.post("skills/remove", first, 409)
        self.assertIn("回收站", blocked["detail"])
        self.store.update(self.uid, {"deleted": False})
        self.assertEqual(await self.post("skills/remove", first), {"ok": True})
        self.assertFalse(disabled.parent.exists())
        self.assertFalse((self.private / "skills/polish.json").exists())
        self.install_app()
        self.assertEqual((await self.http.get(self.base)).json(), [])
        self.assertEqual(other_active.read_bytes(), markdown(text="different"))
        self.assertEqual([s["version"] for s in (await self.http.get("skills")).json()], [second["version"]])
        await self.post(self.base + "/reuse", first, 409)
        await self.post("skills/remove", first, 409)
        await self.post("skills/remove", dict(second, name="../polish"), 422)
        with self.store.connect() as db:
            self.assertIsNone(db.execute("SELECT 1 FROM skill_files WHERE version=?", (first["version"],)).fetchone())
        self.assertEqual(self.store.project(self.uid), self.first)

    async def test_global_uninstall_protects_modified_copies_and_rolls_back_as_a_group(self):
        ref = await self.global_install(markdown())
        for project in (self.base, self.other):
            await self.post(project + "/reuse", ref)
            await self.post(project + "/manage", dict(**ref, action="disable"))
        files = [self.store.private / uid / "disabled-skills/polish/SKILL.md"
                 for uid in (self.uid, self.second["id"])]
        files[1].write_bytes(b"personal edits")
        await self.post("skills/remove", ref, 409)
        await self.post(self.other + "/manage", dict(**ref, action="enable"), 409)
        self.assertEqual(files[1].read_bytes(), b"personal edits")
        self.assertEqual(files[0].read_bytes(), markdown())
        files[1].write_bytes(markdown())
        with patch.object(skills.skill_library, "remove", side_effect=HTTPException(409, "busy")):
            await self.post("skills/remove", ref, 409)
        self.assertTrue(all(file.read_bytes() == markdown() for file in files))
        for project in (self.base, self.other):
            self.assertFalse((await self.http.get(project)).json()[0]["enabled"])
        await self.post("skills/remove", ref)
        self.assertTrue(all(not file.parent.exists() for file in files))
        self.install_app()
        self.assertEqual((await self.http.get("skills")).json(), [])

    async def test_global_uninstall_rechecks_the_staged_copy_and_rejects_linked_records(self):
        ref = await self.global_install(markdown())
        await self.post(self.base + "/reuse", ref)
        await self.post(self.base + "/manage", dict(**ref, action="disable"))
        record = self.private / "skills/polish.json"
        alias = self.data / "alias.json"
        alias.hardlink_to(record)
        await self.post("skills/remove", ref, 409)
        self.assertTrue(alias.samefile(record))
        alias.unlink()
        file = self.private / "disabled-skills/polish/SKILL.md"
        original = Path.rename

        def change_before_move(source, dest):
            if source == file.parent:
                file.write_bytes(b"new local edits")
            return original(source, dest)

        with patch.object(Path, "rename", change_before_move):
            await self.post("skills/remove", ref, 409)
        self.assertEqual(file.read_bytes(), b"new local edits")
        self.assertEqual(json.loads(record.read_bytes())["version"], ref["version"])
        self.assertEqual([item["version"] for item in (await self.http.get("skills")).json()], [ref["version"]])

    async def test_zip_preview_selective_install_and_project_isolation(self):
        body = bundle({
            "source/polish/SKILL.md": markdown(),
            "source/polish/example.tex": b"sample [A]",
            "source/polish/scripts/run.py": b"raise AssertionError('do not execute')",
            "source/polish/other/SKILL.md": markdown("nested"),
            "source/draw/SKILL.md": markdown("draw"),
        })
        obj = await self.upload(body, "skills.zip")
        self.assertEqual(len(obj["items"]), 3)
        selection = {"token": obj["token"], "path": "source/polish/SKILL.md"}
        await self.post(self.other + "/preview", selection, 404)
        info = await self.post("skills/preview", selection)
        self.assertCountEqual(info["files"], ["SKILL.md", "example.tex", "scripts/run.py"])
        self.assertEqual(info["text"], markdown().decode())
        self.assertEqual(info["origin"], "本地上传")
        self.assertFalse(self.active.exists())
        self.assertEqual((await self.http.get(self.base)).json(), [])
        await self.post("skills/install", {**selection, "version": "wrong"}, 422)
        install = {**selection, "version": info["version"]}
        await self.post(self.other + "/install", install, 404)
        await self.post("skills/install", install)
        await self.post(self.base + "/reuse", dict(name=info["name"], version=info["version"]))
        self.assertEqual((await self.http.get(self.other)).json(), [])
        self.assertEqual([p.name for p in self.active.iterdir()], ["polish"])
        self.assertFalse((self.active / "polish/other").exists())
        self.assertEqual((self.active / "polish/example.tex").read_bytes(), b"sample [A]")
        self.assertEqual(skill_text(self.root, ["polish"]), {"polish": markdown().decode()})
        with self.assertRaises(HTTPException):
            skill_text(self.store.root(self.second["id"]), ["polish"])
        self.assertEqual(self.first["revision"], self.store.project(self.uid)["revision"])
        self.assertEqual(len(self.store.history(self.uid)), 1)

    async def test_manage_update_while_disabled_and_persistent_install(self):
        older = await self.global_install(markdown())
        newer = await self.global_install(markdown(text="New instructions"))
        await self.post(self.base + "/reuse", older)
        control = {"name": "polish", "version": older["version"]}
        disabled = await self.post(self.base + "/manage", {**control, "action": "disable"})
        self.assertFalse(disabled[0]["enabled"])
        with self.assertRaises(HTTPException):
            skill_text(self.root, ["polish"])
        self.assertTrue((self.private / "disabled-skills/polish/SKILL.md").is_file())
        await self.post(self.base + "/reuse", newer, 409)
        await self.post(self.base + "/reuse", {**newer, "replace": older["version"]})
        await self.post(self.base + "/manage", {**control, "action": "remove"}, 409)
        self.install_app()
        items = (await self.http.get(self.base)).json()
        self.assertFalse(items[0]["enabled"])
        self.assertEqual(items[0]["version"], newer["version"])
        manage = {**control, "version": newer["version"]}
        await self.post(self.base + "/manage", {**manage, "action": "enable"})
        self.assertIn("New instructions", skill_text(self.root, ["polish"])["polish"])
        await self.post(self.base + "/manage", {**manage, "action": "remove"})
        self.assertEqual((await self.http.get(self.base)).json(), [])
        self.assertFalse((self.active / "polish").exists())

    async def test_local_library_persists_offline_and_enabled_state_stays_per_project(self):
        instructions = b"\xef\xbb\xbf" + markdown()
        archive = bundle({"kit/polish/SKILL.md": instructions,
                          "kit/polish/assets/sample.png": b"\x00\xff",
                          "kit/polish/scripts/task.py": b"raise Exception('never execute')",
                          "kit/unselected/SKILL.md": markdown("unselected")})
        batch = await self.upload(archive, "kit.zip")
        choice = dict(token=batch["token"], path="kit/polish/SKILL.md")
        preview = await self.post("skills/preview", choice)
        ref = dict(name="polish", version=preview["version"])
        self.assertEqual((await self.http.get("skills")).json(), [])
        await self.post(self.other + "/reuse", ref, 409)
        await self.post("skills/install", {**choice, "version": ref["version"]})
        await self.post(self.base + "/reuse", ref)
        self.install_app()
        library = (await self.http.get("skills")).json()
        self.assertEqual(library, [{**preview, "instructionBytes": len(instructions)}])
        self.assertEqual((await self.http.get(self.other)).json(), [])
        self.assertEqual((await self.post(self.other + "/reuse", ref)), {"name": "polish"})
        second = self.store.root(self.second["id"])
        copy = second / ".agents/skills/polish"
        self.assertFalse((self.active / "polish/SKILL.md").samefile(copy / "SKILL.md"))
        self.assertEqual((copy / "SKILL.md").read_bytes(), instructions)
        self.assertEqual((copy / "assets/sample.png").read_bytes(), b"\x00\xff")
        self.assertEqual((await self.http.get(self.other)).json(), [dict(**library[0], enabled=True)])
        await self.post(self.base + "/manage", dict(**ref, action="disable"))
        self.assertEqual(skill_text(second, ["polish"]), {"polish": markdown().decode()})
        self.install_app()
        self.assertFalse((await self.http.get(self.base)).json()[0]["enabled"])
        self.assertTrue((await self.http.get(self.other)).json()[0]["enabled"])
        for project in (self.base, self.other):
            await self.post(project + "/manage", dict(**ref, action="remove"))
        self.store.update(self.uid, {"deleted": True})
        self.store.purge(self.uid)
        self.install_app()
        self.assertEqual((await self.http.get("skills")).json(), library)
        await self.post(self.other + "/reuse", ref)
        self.assertEqual((copy / "SKILL.md").read_bytes(), instructions)
        self.assertEqual(self.store.project(self.second["id"])["revision"], self.second["revision"])

    async def test_library_version_selection_replacement_and_hash_verification(self):
        old = await self.global_install(markdown())
        new = await self.global_install(markdown(text="Version 2"))
        first = {"name": "polish", "version": old["version"]}
        second = {"name": "polish", "version": new["version"]}
        await self.post(self.base + "/reuse", old)
        await self.post(self.base + "/reuse", dict(**new, replace=old["version"]))
        versions = [i["version"] for i in (await self.http.get("skills")).json()]
        self.assertEqual(versions, [new["version"], old["version"]])
        await self.post(self.other + "/reuse", first)
        await self.post(self.other + "/manage", dict(**first, action="disable"))
        await self.post(self.other + "/reuse", second, 409)
        await self.post(self.other + "/reuse", dict(**second, replace=new["version"]), 409)
        await self.post(self.other + "/reuse", dict(**second, replace=old["version"]))
        self.assertFalse((await self.http.get(self.other)).json()[0]["enabled"])
        await self.post(self.other + "/manage", dict(**second, action="enable"))
        root = self.store.root(self.second["id"])
        self.assertIn("Version 2", skill_text(root, ["polish"])["polish"])
        self.assertEqual(len((await self.http.get("skills")).json()), 2)
        with self.store.connect(True) as db:
            db.execute("UPDATE skill_files SET data=? WHERE version=?", (markdown(text="Tampered"), old["version"]))
        await self.post(self.other + "/reuse", dict(**first, replace=new["version"]), 409)
        self.assertIn("Version 2", skill_text(root, ["polish"])["polish"])
        with self.store.connect(True) as db:
            db.execute("UPDATE skill_files SET path='../bad' WHERE version=?", (old["version"],))
        await self.post(self.other + "/reuse", dict(**first, replace=new["version"]), 422)
        self.assertFalse((root / ".agents/skills/bad").exists())
        await self.post(self.other + "/reuse", dict(first, name="../bad"), 422)

    async def test_import_verified_legacy_installs_only(self):
        data = await self.global_install(markdown())
        changed = await self.global_install(markdown("changed"))
        await self.post(self.base + "/reuse", data)
        await self.post(self.base + "/reuse", changed)
        ref = dict(name="polish", version=data["version"])
        await self.post(self.base + "/manage", dict(**ref, action="disable"))
        (self.active / "changed/SKILL.md").write_bytes(markdown("changed", text="not approved"))
        manifest = self.private / "skills/polish.json"
        entry = json.loads(manifest.read_bytes())
        del entry["sha256"]
        manifest.write_text(json.dumps(entry), encoding="utf8")
        # Simulate upgrading from the project-only layout.
        with self.store.connect(True) as db:
            db.execute("DELETE FROM skill_library")
        self.install_app()
        self.store.update(self.uid, {"deleted": True})
        self.assertEqual((await self.http.get(self.base)).status_code, 404)
        await self.post(self.base + "/reuse", ref, 404)
        self.assertEqual((await self.http.get("skills")).json(), [])
        self.store.update(self.uid, {"deleted": False})
        self.assertEqual([item["name"] for item in (await self.http.get("skills")).json()], ["polish"])
        local = (await self.http.get("skills")).json()
        self.assertEqual([item["name"] for item in local], ["polish"])
        await self.post(self.other + "/reuse", ref)
        self.assertEqual(skill_text(self.store.root(self.second["id"]), ["polish"])["polish"], markdown().decode())
        self.assertFalse((self.active / "polish").exists())

    async def test_update_and_uninstall_reject_local_drift_including_hidden_files(self):
        upload = await self.upload(bundle({"p/SKILL.md": markdown(), "p/notes/a.txt": b"old"}), "p.zip")
        selected = {"token": upload["token"], "path": "p/SKILL.md"}
        info = await self.post("skills/preview", selected)
        await self.post("skills/install", {**selected, "version": info["version"]})
        await self.post(self.base + "/reuse", dict(name=info["name"], version=info["version"]))
        meta = self.private / "skills/polish.json"
        self.assertEqual(json.loads(meta.read_bytes())["sha256"]["notes/a.txt"], hashlib.sha256(b"old").hexdigest())
        remove = dict(name="polish", version=info["version"], action="remove")
        update = {**await self.global_install(markdown(text="updated")), "replace": info["version"]}
        directory = self.active / "polish"

        async def blocked():
            await self.post(self.base + "/reuse", update, 409)
            await self.post(self.base + "/manage", remove, 409)
            self.assertEqual((directory / "SKILL.md").read_bytes(), markdown())
            self.assertEqual(json.loads(meta.read_bytes())["version"], info["version"])

        note = directory / "notes/a.txt"
        note.write_bytes(b"new")
        await blocked()
        self.assertEqual(note.read_bytes(), b"new")
        note.unlink()
        await blocked()
        self.assertFalse(note.exists())
        note.write_bytes(b"old")
        extra = directory / "notes/.local"
        extra.mkdir()
        await blocked()
        self.assertTrue(extra.is_dir())
        extra.rmdir()
        await self.post(self.base + "/manage", {**remove, "action": "disable"})
        directory = self.private / "disabled-skills/polish"
        extra = directory / "my-notes.txt"
        extra.write_bytes(b"keep")
        await blocked()
        self.assertEqual(extra.read_bytes(), b"keep")
        extra.unlink()
        # Simulate a pre-hash installation. Only unmodified legacy files may be removed.
        record = json.loads(meta.read_bytes())
        del record["sha256"]
        meta.write_text(json.dumps(record), encoding="utf8")
        note = directory / "notes/a.txt"
        note.write_bytes(b"new")
        await blocked()
        note.write_bytes(b"old")
        await self.post(self.base + "/manage", remove)

    async def test_removal_rechecks_after_rename_and_rejects_links(self):
        info = await self.global_install(markdown())
        await self.post(self.base + "/reuse", info)
        control = dict(name="polish", version=info["version"], action="remove")
        file = self.active / "polish/SKILL.md"
        original = Path.rename

        def concurrent_change(source, dest):
            if source == file.parent:
                file.write_bytes(b"local changes")
            return original(source, dest)

        with patch.object(Path, "rename", concurrent_change):
            await self.post(self.base + "/manage", control, 409)
        self.assertEqual(file.read_bytes(), b"local changes")
        sibling = self.data / "copy.md"
        file.write_bytes(markdown())
        sibling.hardlink_to(file)
        await self.post(self.base + "/manage", control, 409)
        self.assertTrue(file.samefile(sibling))
        sibling.unlink()
        await self.post(self.base + "/manage", control)

    async def test_legacy_github_digest_verified_offline(self):
        root = self.data / "legacy"
        root.mkdir()
        data = markdown()
        git_blob = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        key = "writing/polish/SKILL.md"
        version = hashlib.sha256(json.dumps([(key, (git_blob, len(data)))]).encode()).hexdigest()
        item = {"path": key, "files": ["SKILL.md"], "branch": "main", "version": version}
        file = root / "SKILL.md"
        file.write_bytes(data)
        skills.verify_install(root, item)
        file.write_bytes(data + b"\n")
        with self.assertRaises(HTTPException):
            skills.verify_install(root, item)

    async def test_export_copy_restore_and_search_exclude_installed_skills(self):
        obj = await self.upload(bundle({
            "SKILL.md": markdown(),
            "instructions.tex": b"private [A]",
            "secret.bib": b"@book{private-key,",
        }), "skills.zip")
        selected = {"token": obj["token"], "path": "SKILL.md"}
        info = await self.post("skills/preview", selected)
        await self.post("skills/install", {**selected, "version": info["version"]})
        await self.post(self.base + "/reuse", dict(name=info["name"], version=info["version"]))
        private = self.active / "polish" / "instructions.tex"
        public = set(self.store.snapshot(self.uid)[1])
        self.assertFalse(any(p.startswith(".") for p in public))
        files = (await self.http.get(self.project + "/files")).json()["files"]
        self.assertEqual({f["path"] for f in files if f["kind"] == "file"}, public)
        target = (await self.http.get(self.project + "/file", params={"path": ".agents/skills/polish/SKILL.md"}))
        self.assertEqual(target.status_code, 422)
        with zipfile.ZipFile(io.BytesIO((await self.http.get(self.project + "/export")).content)) as z:
            self.assertEqual({p for p in z.namelist() if not p.endswith("/")}, public)
        copied = await self.post(self.project + "/copy", {"name": "copy"}, 201)
        self.assertFalse((self.store.root(copied["id"]) / ".agents").exists())
        self.assertEqual((await self.http.get("projects/" + copied["id"] + "/skills")).json(), [])
        self.assertEqual((await self.http.get(self.project + "/citations")).json(), ["FooBar", "Zhang2026"])
        result = await self.post(self.project + "/find", {"query": "[A]"})
        self.assertEqual(result["count"], 3)
        self.assertEqual({(r["path"], r["line"]) for r in result["rows"]}, {("main.tex", 2), ("chapters/method.tex", 1)})
        change = {"query": "[A]", "revision": self.first["revision"], "replacement": "[X]"}
        changed = await self.post(self.project + "/replace", change)
        self.assertEqual(self.store.read(self.uid, "main.tex").count(b"[X]"), 2)
        self.assertEqual(self.store.read(self.uid, "chapters/method.tex"), "实验 [X]".encode())
        self.assertEqual(self.store.read(self.uid, "figure.png"), b"image [A]")
        self.assertEqual(self.store.read(self.uid, "other.tex"), b"\xff [A]")
        self.assertEqual(private.read_bytes(), b"private [A]")
        await self.post(self.project + "/replace", {**change, "query": "[X]"}, 409)
        self.install_app()
        persisted = await self.post(self.project + "/find", {"query":"[X]"})
        self.assertEqual(persisted["count"], 3)
        self.assertTrue(skill_text(self.root, ["polish"]))
        self.store.restore(self.uid, changed["revision"], self.first["revision"])
        self.assertEqual(self.store.snapshot(self.uid)[1], self.store.snapshot(copied["id"])[1])
        self.assertEqual(private.read_bytes(), b"private [A]")

    async def test_known_preconfigured_subfolders_and_limits(self):
        obj = await self.upload(bundle({"docs/.agents/skills/polish/SKILL.md": markdown(),
                                        "docs/.gitignore": b"notes"}), "mine.zip")
        path = obj["items"][0]["path"]
        selected = {"token": obj["token"], "path": path}
        info = await self.post("skills/preview", selected)
        self.assertEqual(info["files"], ["SKILL.md"])
        await self.post("skills/install", {**selected, "version": info["version"]})
        await self.post(self.base + "/reuse", dict(name=info["name"], version=info["version"]))
        self.assertEqual((self.active / "polish/SKILL.md").read_bytes(), markdown())
        await self.upload(bundle({"docs/.env": b"secret", "SKILL.md": markdown()}), "bad.zip", 422)
        paper = markdown(name="academic-paper", text="x" * 76000)
        await self.post(self.base + "/reuse", await self.global_install(paper))
        self.assertEqual(skill_text(self.root, ["academic-paper"])["academic-paper"], paper.decode())
        large = await self.prepared(markdown(name="large", text="x" * 131072))
        await self.post("skills/install", large, 422)
        self.assertFalse((self.active / "large").exists())

    async def test_preview_expiry_and_unsafe_uploads(self):
        with patch.object(skills, "time", Mock(monotonic=Mock(return_value=0))):
            result = await self.upload(markdown())
        with patch.object(skills, "time", Mock(monotonic=Mock(return_value=901))):
            await self.post("skills/preview", {"token":result["token"],"path":"SKILL.md"}, 409)
        await self.upload(b"bad archive", "bad.zip", 422)
        for path in ("../SKILL.md", "dir/../../SKILL.md", "C:/SKILL.md", "folder/CON.txt"):
            await self.upload(bundle({path: markdown()}), "bad.zip", 422)
        link = zipfile.ZipInfo("dir/SKILL.md")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        await self.upload(bundle({link: markdown()}), "link.zip", 422)
        self.assertFalse(self.active.exists())

    async def test_mock_github_tree_is_pinned_and_selective(self):
        source = markdown(text="source")
        blob_id = hashlib.sha1(f"blob {len(source)}\0".encode() + source).hexdigest()
        entry = dict(path="skills/polish/SKILL.md", mode="100644", type="blob", sha=blob_id, size=len(source))
        tree = json.dumps({"tree": [entry, {**entry, "path": "other/SKILL.md"}]}).encode()
        github = {"url": "https://github.com/example/research/tree/main/skills/polish"}
        with patch.object(skill_sources, "download", side_effect=[tree, source, b"wrong data"]) as read:
            available = await self.post("skills/github", github)
            self.assertEqual([x["path"] for x in available["items"]], [entry["path"]])
            self.assertEqual(read.call_count, 1)
            ref = {"token":available["token"], "path":entry["path"]}
            info = await self.post("skills/preview", ref)
            self.assertEqual(info["text"], source.decode())
            self.assertTrue(read.call_args.args[0].endswith("/git/blobs/" + blob_id))
            await self.post("skills/install", {**ref, "version":info["version"]}, 422)
            self.assertFalse(self.active.exists())
        for url in ("http://github.com/user/project", "https://example.com/user/project", "https://github.com/a/.."):
            await self.post("skills/github", {"url":url}, 422)

    async def test_github_archive_verifies_each_file_and_installs_selected_skill_only(self):
        files = {"plot/SKILL.md": markdown("plot"), "plot/examples/a.tex": b"example",
                 "plot/sub/SKILL.md": markdown("sub"), "other/SKILL.md": markdown("other")}
        archive = {"research-head/" + path: content for path, content in files.items()}
        tampered = bundle({**archive, "research-head/plot/examples/a.tex": b"changed"})
        resp = [tree_payload(files), files["plot/SKILL.md"], files["plot/SKILL.md"], tampered,
                files["plot/SKILL.md"], bundle(archive)]
        with patch.object(skill_sources, "download", side_effect=resp) as read:
            batch = await self.post("skills/github", {"url": "https://github.com/example/research"})
            choice = dict(token=batch["token"], path="plot/SKILL.md")
            preview = await self.post("skills/preview", choice)
            self.assertEqual(read.call_count, 2)
            self.assertEqual(preview["files"], ["SKILL.md", "examples/a.tex"])
            selected = dict(**choice, version=preview["version"])
            await self.post("skills/install", selected, 422)
            self.assertFalse(self.active.exists())
            await self.post("skills/install", selected)
            await self.post(self.base + "/reuse", dict(name="plot", version=preview["version"]))
            self.assertEqual(read.call_args.args, ("https://codeload.github.com/example/research/zip/HEAD",
                                                  skill_sources.MAX_SIZE))
        self.assertEqual((self.active / "plot/examples/a.tex").read_bytes(), b"example")
        self.assertFalse((self.active / "plot/sub").exists())
        self.assertEqual([p.name for p in self.active.iterdir()], ["plot"])
        self.install_app()
        await self.post(self.other + "/reuse", dict(name="plot", version=preview["version"]))
        reused = (await self.http.get(self.other)).json()[0]
        self.assertEqual(reused["branch"], "HEAD")
        self.assertEqual(reused["origin"], "https://github.com/example/research")
        copy = self.store.root(self.second["id"]) / ".agents/skills/plot"
        self.assertEqual((copy / "examples/a.tex").read_bytes(), b"example")
        self.assertFalse((copy / "sub").exists())
        await self.post(self.other + "/manage", dict(action="remove", name="plot", version=preview["version"]))
        with patch.object(skill_sources, "download", side_effect=[tree_payload(files)]) as fetch:
            repo = dict(url="https://github.com/example/research", branch="main")
            batch = await self.post("skills/github", repo)
            same = dict(token=batch["token"], path="plot/SKILL.md")
            info = await self.post("skills/preview", same)
            self.assertEqual(info, dict(preview, branch="main"))
            await self.post("skills/install", dict(**same, version=info["version"]))
            await self.post(self.other + "/reuse", dict(name="plot", version=info["version"]))
            self.assertEqual(fetch.call_count, 1)
            self.assertIn("/git/trees/main", fetch.call_args.args[0])
        self.assertEqual((copy / "examples/a.tex").read_bytes(), b"example")

    async def test_github_large_repository_only_fetches_requested_files(self):
        selected = {"plot/SKILL.md": markdown("plot"), "plot/examples/a.tex": b"example"}
        data = json.loads(tree_payload(selected))
        data["tree"].append({**data["tree"][-1], "path": "other/large.bin", "size": 80_000_000})
        with patch.object(skill_sources, "download", return_value=json.dumps(data).encode()):
            src = skill_sources.Source.github("https://github.com/example/skills/tree/main/plot", "")
        self.assertFalse(src.archive_eligible)
        with patch.object(skill_sources, "download", side_effect=lambda url, *_: (
                selected["plot/SKILL.md"] if "/git/blobs/" in url else selected["plot/examples/a.tex"])) as read:
            result = src.selected(list(selected))
        self.assertEqual(result, selected)
        self.assertEqual(read.call_count, 2)
        urls = {call.args[0] for call in read.call_args_list}
        self.assertIn("https://raw.githubusercontent.com/example/skills/main/plot/examples/a.tex", urls)
        self.assertFalse(any("other/" in url for url in urls))

    async def test_subdirectory_import_keeps_parent_notices_and_local_terms_on_reuse(self):
        path = "bundle/plot/SKILL.md"
        sha = "d" * 40
        files = {path: markdown("plot"), "LICENSE": b"MIT", "bundle/COPYING": b"ISC",
                 "bundle/plot/LICENSE.md": b"CC-BY-NC-4.0", "other/SKILL.md": markdown("other")}
        pack = bundle({"project-" + sha + "/" + key: data for key, data in files.items()})
        url = f"https://github.com/example/research/blob/{sha}/{path}"

        def read(location, *_):
            if location.startswith("https://api.github.com/"):
                return tree_payload(files)
            if location.startswith("https://codeload.github.com/"):
                return pack
            prefix = f"https://raw.githubusercontent.com/example/research/{sha}/"
            self.assertTrue(location.startswith(prefix))
            return files[location.removeprefix(prefix)]

        with patch.object(skill_sources, "download", side_effect=read):
            batch = await self.post("skills/github", {"url": url})
            self.assertEqual([i["path"] for i in batch["items"]], [path])
            ref = dict(token=batch["token"], path=path)
            view = await self.post("skills/preview", ref)
            self.assertEqual(view["commit"], sha)
            self.assertEqual(view["license"], "CC-BY-NC-4.0")
            self.assertEqual(view["licensePath"], "bundle/plot/LICENSE.md")
            self.assertEqual(view["licenseStatus"], "identified")
            await self.post("skills/install", dict(**ref, version=view["version"]))
        await self.post(self.base + "/reuse", dict(name="plot", version=view["version"]))
        self.assertEqual((self.active / "plot/YY-LICENSES/root/LICENSE").read_bytes(), b"MIT")
        self.assertEqual((self.active / "plot/YY-LICENSES/level-1/COPYING").read_bytes(), b"ISC")
        saved = (await self.http.get(self.base)).json()[0]
        self.assertEqual(saved["license"], "CC-BY-NC-4.0")

    async def test_deletion_revokes_project_access_and_purge_removes_private_data(self):
        item = await self.global_install(markdown())
        await self.post(self.base + "/reuse", item)
        self.store.update(self.uid, {"deleted":True})
        self.assertEqual((await self.http.get(self.base)).status_code, 404)
        self.store.update(self.uid, {"deleted":False})
        self.assertEqual((await self.http.get(self.base)).json()[0]["name"], "polish")
        self.store.update(self.uid, {"deleted":True})
        self.store.purge(self.uid)
        self.assertFalse(self.root.exists())
        self.assertFalse(self.private.exists())
        self.assertEqual((await self.http.get(self.other)).json(), [])
