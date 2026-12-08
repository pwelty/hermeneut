#!/usr/bin/env python3
"""Run the installed CHECK source against synthetic Docker boundaries, never a daemon.

Real /bin/sh, sha256sum and Node execute the production hook and its JavaScript.
Only Docker transport and global fetch are substituted. Each subprocess receives
an allowlisted credential-free environment; owned process groups are reaped.
Use a network namespace around this test for an additional no-egress fence.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[3]
HOOK = SOURCE / "deploy/autodeploy/checks/hermeneut.sh"
SHA = "a" * 40
OTHER = "b" * 40
INPUTS = ("src", "migrations", "public", "themes", "examples", "scripts")
NODE = shutil.which("node")
SHA256SUM = shutil.which("sha256sum")

# This is a boundary emulator, not a reimplementation of CHECK. Reject every
# unexpected Docker argument and run real tools in the synthetic image workdir.
DOCKER = r'''import json, os, pathlib, subprocess, sys
root = pathlib.Path(os.environ["FIXTURE"])
s = json.loads((root / "state.json").read_text())
a = sys.argv[1:]
with (root / "docker.jsonl").open("a") as log:
    log.write(json.dumps(a) + "\n")
if a == ["compose", "ps", "-q", "hermeneut"]:
    count = root / "ps-count"
    n = int(count.read_text()) if count.exists() else 0
    count.write_text(str(n + 1))
    print(s.get("replacement", s["cid"]) if n else s["cid"])
elif len(a) == 4 and a[:2] == ["inspect", "-f"]:
    if a[3] != s["known_cid"]:
        sys.exit(44)
    if a[2] == "{{.State.Status}} {{.State.Health.Status}}":
        print(s["health"])
    elif a[2] == "{{.Image}}":
        print(s["image"])
    else:
        sys.exit(45)
elif a == ["image", "inspect", "-f", "{{.Id}}", "hermeneut:" + s["sha"]]:
    print(s["tag_image"])
elif a == ["exec", "-i", s["known_cid"], "sha256sum", "--check", "--status"]:
    manifest = sys.stdin.buffer.read()
    (root / "manifest").write_bytes(manifest)
    p = subprocess.run([os.environ["REAL_SHA256SUM"], "--check", "--status"],
                       input=manifest, cwd=root / "image", env=os.environ)
    sys.exit(p.returncode)
elif len(a) == 6 and a[:4] == ["exec", s["known_cid"], "node", "-e"]:
    env = dict(os.environ)
    env["HERMENEUT_BUILD_SHA"] = s["env_sha"]
    env["MOCK_READY"] = json.dumps(s["ready"])
    env["MOCK_OK"] = "1" if s["http_ok"] else "0"
    os.chdir(root / "image")
    os.execve(os.environ["REAL_NODE"], [os.environ["REAL_NODE"], "--require",
              str(root / "fetch.cjs"), "-e", a[4], a[5]], env)
else:
    print("Unexpected Docker operation: " + repr(a), file=sys.stderr)
    sys.exit(46)
'''

FETCH = r'''// Only global fetch is mocked: the hook's -e program executes unchanged.
const fs = require('node:fs');
globalThis.fetch = async (url, options) => {
  if (url !== 'http://127.0.0.1:3000/health/ready' || !options?.signal)
    throw new Error('Unexpected network operation');
  fs.appendFileSync(process.env.FIXTURE + '/fetch.jsonl', JSON.stringify({url}) + '\n');
  if (process.env.MOCK_THROW === '1') throw new Error('synthetic transport failure');
  return {ok: process.env.MOCK_OK === '1', json: async () => JSON.parse(process.env.MOCK_READY)};
};
'''


class CheckTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(NODE and SHA256SUM, "real Node and sha256sum required")
        self.tmp = tempfile.TemporaryDirectory(prefix="autodeploy-check-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.release = self.root / "release"
        self.image = self.root / "image"
        self.children = []
        self.addCleanup(self.cleanup_children)
        self.release.mkdir()
        # Keep the fixture aligned with the actual Dockerfile COPY inputs and
        # .dockerignore policy. No app modules or credentials are imported.
        dockerfile = (SOURCE / "Dockerfile").read_text()
        for name in INPUTS:
            self.assertIn(f"COPY {name} ./{name}", dockerfile)
        self.assertEqual([line for line in (SOURCE / ".dockerignore").read_text().splitlines()
                          if line and not line.startswith("#")],
                         [".git", "node_modules", "var", "config/*.yaml", ".env", ".env.*",
                          "!.env.example", "deploy", "docs", "history", "test", "*.md", "!README.md", ".DS_Store"])
        for name in INPUTS:
            (self.release / name).mkdir()
            (self.release / name / "fixture.txt").write_text(f"synthetic {name}\n")
        (self.release / "src/nested").mkdir()
        (self.release / "src/nested/module.ts").write_text("export const fixture = true;\n")
        (self.release / "src/README.md").write_text("packaged README exception\n")
        # Docker's rooted *.md pattern excludes root Markdown, not src/notes.md.
        # Only **/*.md would exclude this nested packaged file.
        (self.release / "src/notes.md").write_text("packaged nested Markdown\n")
        (self.release / "notes.md").write_text("excluded root Markdown\n")
        (self.release / "package.json").write_text('{"name":"synthetic-check-fixture","version":"1.0.0"}\n')
        (self.release / "package-lock.json").write_text('{"lockfileVersion":3}\n')
        (self.release / "deploy/tailscale").mkdir(parents=True)
        (self.release / "deploy/private.txt").write_text("not part of image\n")
        self.image.mkdir()
        for name in INPUTS:
            shutil.copytree(self.release / name, self.image / name)
        for name in ("package.json", "package-lock.json"):
            shutil.copy2(self.release / name, self.image / name)
        self.state = {"sha": SHA, "cid": "container-good", "known_cid": "container-good",
                      "health": "running healthy", "image": "sha256:" + "1" * 64,
                      "tag_image": "sha256:" + "1" * 64, "env_sha": SHA, "http_ok": True,
                      "ready": {"status": "ready", "database": True, "migrations": True, "build_sha": SHA}}
        (self.root / "bin").mkdir()
        docker = self.root / "bin/docker"
        docker.write_text(f"#!{sys.executable}\n" + DOCKER)
        docker.chmod(0o700)
        (self.root / "fetch.cjs").write_text(FETCH)
        (self.root / "home").mkdir()
        self.env = {"PATH": str(self.root / "bin") + ":/usr/local/bin:/usr/bin:/bin",
                    "HOME": str(self.root / "home"), "TMPDIR": str(self.root), "LC_ALL": "C",
                    "RELEASE": str(self.release), "SHA": SHA, "FIXTURE": str(self.root),
                    "REAL_NODE": NODE, "REAL_SHA256SUM": SHA256SUM}

    def cleanup_children(self):
        for child in self.children:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.communicate(timeout=3)

    def run_check(self):
        (self.root / "state.json").write_text(json.dumps(self.state))
        child = subprocess.Popen(["/bin/sh", str(HOOK)], env=self.env,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                 text=True, start_new_session=True)
        self.children.append(child)
        output, _ = child.communicate(timeout=15)
        calls = [json.loads(line) for line in (self.root / "docker.jsonl").read_text().splitlines()]
        self.assertNotIn("Unexpected Docker operation", output, output)
        return child.returncode, output, calls

    def refuse(self):
        rc, output, calls = self.run_check()
        self.assertNotEqual(rc, 0, output)
        self.assertNotIn("verified container=", output)
        return calls

    def test_good_source_health_succeeds(self):
        rc, output, _ = self.run_check()
        self.assertEqual(rc, 0, output)
        self.assertIn(f"verified container=container-good image={self.state['image']} sha={SHA}", output)

    def test_source_manifest_matches_docker_ignore_policy(self):
        rc, output, calls = self.run_check()
        self.assertEqual(rc, 0, output)
        manifest = (self.root / "manifest").read_text()
        paths = {line.split("  ", 1)[1] for line in manifest.splitlines()}
        self.assertEqual(paths, {str(p.relative_to(self.image)) for p in self.image.rglob("*") if p.is_file()})
        self.assertIn("src/README.md", paths)
        self.assertIn("src/notes.md", paths)
        self.assertNotIn("notes.md", paths)
        self.assertFalse(any(p.startswith("deploy/") for p in paths))
        self.assertEqual(sum(call[:1] == ["exec"] and "node" in call for call in calls), 1)
        self.assertEqual(len((self.root / "fetch.jsonl").read_text().splitlines()), 1)
        self.assertEqual((self.root / "ps-count").read_text(), "2")

    def test_wrong_readiness_sha(self):
        self.state["ready"]["build_sha"] = OTHER
        self.refuse()
        self.assertTrue((self.root / "fetch.jsonl").exists(), "must execute readiness probe")

    def test_wrong_image_environment_sha(self):
        self.state["env_sha"] = OTHER
        self.refuse()
        self.assertFalse((self.root / "fetch.jsonl").exists(), "env refusal precedes network")

    def test_wrong_tagged_image_id(self):
        self.state["tag_image"] = "sha256:" + "2" * 64
        self.refuse()
        self.assertFalse((self.root / "manifest").exists())

    def test_packaged_source_mismatch(self):
        (self.image / "src/nested/module.ts").write_text("not the release source\n")
        self.refuse()
        self.assertTrue((self.root / "manifest").exists())
        self.assertFalse((self.root / "fetch.jsonl").exists())

    def test_nested_markdown_packaged_source_mismatch(self):
        (self.image / "src/notes.md").write_text("wrong packaged Markdown\n")
        self.refuse()

    def test_missing_packaged_source(self):
        (self.image / "scripts/fixture.txt").unlink()
        self.refuse()

    def test_readme_exception_mismatch(self):
        (self.image / "src/README.md").write_text("incorrect README\n")
        self.refuse()

    def test_package_lock_mismatch(self):
        (self.image / "package-lock.json").write_text("{}\n")
        self.refuse()

    def test_wrong_container(self):
        self.state["cid"] = "container-unrelated"
        self.refuse()

    def test_stale_container_image(self):
        self.state["image"] = "sha256:" + "3" * 64
        self.refuse()

    def test_unhealthy_container(self):
        self.state["health"] = "running unhealthy"
        self.refuse()

    def test_stopped_container(self):
        self.state["health"] = "exited healthy"
        self.refuse()

    def test_no_container(self):
        self.state["cid"] = ""
        self.refuse()

    def test_multiple_containers(self):
        self.state["cid"] = "container-good\ncontainer-other"
        self.refuse()

    def test_replacement_race_after_successful_probes(self):
        self.state["replacement"] = "container-replacement"
        self.refuse()
        self.assertTrue((self.root / "fetch.jsonl").exists(), "must reach readiness before replacement refusal")
        self.assertEqual((self.root / "ps-count").read_text(), "2")

    def test_database_not_ready(self):
        self.state["ready"]["database"] = False
        self.refuse()

    def test_migrations_not_ready(self):
        self.state["ready"]["migrations"] = False
        self.refuse()

    def test_http_error(self):
        self.state["http_ok"] = False
        self.refuse()

    def test_transport_failure(self):
        self.env["MOCK_THROW"] = "1"
        self.refuse()


if __name__ == "__main__":
    print(f"HOOK={HOOK} SHA256={hashlib.sha256(HOOK.read_bytes()).hexdigest()}", flush=True)
    print(f"NODE={NODE}", flush=True)
    unittest.main(verbosity=2)
