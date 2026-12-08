#!/usr/bin/env python3
"""Credential-free engine regression: python3 deploy/autodeploy/test/safety.test.py.

AUTODEPLOY_TEST_ENGINE selects an unchanged engine for negative controls. Real Git,
filesystem tools and engine processes are used; only named failing operations are
intercepted. ACTIVATE changes simulated runtime, never current or receipts. Seeded
accepted releases keep original-engine failures out of fixture setup. The config
explicitly sets the fixture PATH so even engines which normalize PATH at startup
exercise exactly the same failure injections.
"""
import hashlib
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest


ENGINE = Path(os.environ.get("AUTODEPLOY_TEST_ENGINE", Path(__file__).resolve().parents[1] / "autodeploy")).resolve()


def real_tool(name):
    path = shutil.which(name)
    if path is None:
        raise RuntimeError(f"Required local tool is missing: {name}")
    return path


TOOLS = {name: real_tool(name) for name in ("git", "tar", "mkdir", "mv")}


class SafetyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="autodeploy-safety-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root / "repo"
        self.app = self.root / "app"
        self.state = self.root / "state" / "demo"
        self.etc = self.root / "etc"
        self.bin = self.root / "bin"
        self.processes = []
        self.addCleanup(self.cleanup_processes)
        for directory in (self.repo, self.app / "shared", self.state, self.etc / "apps.d", self.bin, self.root / "locks", self.root / "home"):
            directory.mkdir(parents=True, exist_ok=True)
        # Do not inherit tokens, SSH agents, Git configuration or service credentials.
        self.env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(self.root / "home"),
                    "TMPDIR": str(self.root), "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0", "GIT_ALLOW_PROTOCOL": "file",
                    "AUTODEPLOY_ETC": str(self.etc), "AUTODEPLOY_STATE": str(self.state.parent),
                    "AUTODEPLOY_LOCKS": str(self.root / "locks")}
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Safety fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.older = self.commit("older")
        self.seed_release(self.older)
        self.previous = self.commit("previous")
        self.seed_release(self.previous)
        (self.app / "current").symlink_to("releases/" + self.previous)
        (self.app / "runtime").write_text(self.previous + "\n")
        (self.state / "accepted").write_text(f"{self.previous} {self.older}\n")
        (self.app / "shared" / "receipts.log").write_text(f"fixture deployed={self.previous} previous={self.older}\n")
        self.candidate = self.commit("candidate")
        self.write_scripts()
        self.configure()

    def git(self, *args):
        result = subprocess.run([TOOLS["git"], "-C", str(self.repo), *args], env=self.env,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def commit(self, version):
        (self.repo / "version").write_text(version + "\n")
        self.git("add", "version")
        self.git("commit", "-qm", version)
        self.git("branch", "-f", "production", "HEAD")
        return self.git("rev-parse", "HEAD")

    def seed_release(self, sha):
        release = self.app / "releases" / sha
        release.mkdir(parents=True)
        archive = subprocess.run([TOOLS["git"], "-C", str(self.repo), "archive", sha], env=self.env,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
        self.assertEqual(archive.returncode, 0, archive.stderr)
        subprocess.run([TOOLS["tar"], "-xf", "-", "-C", str(release)], input=archive.stdout,
                       env=self.env, check=True, timeout=10)
        (release / "DEPLOYED").write_text(sha + "\n")

    def write_scripts(self):
        (self.root / "activate.sh").write_text('''set -eu
printf '%s %s\\n' "$SHA" "${PREV:-none}" >> "$DIR/activations"
test -f "$RELEASE/version"
printf '%s\\n' "$SHA" > "$DIR/runtime"
''')
        (self.root / "check.sh").write_text('''set -eu
printf '%s\\n' "$SHA" >> "$DIR/checks"
test -f "$RELEASE/version"
test "$(cat "$DIR/runtime")" = "$SHA"
if test -f "$DIR/reject-check" && grep -qx "$SHA" "$DIR/reject-check"; then exit 43; fi
''')
        (self.root / "backup.sh").write_text('''set -eu
printf '%s\\n' "$SHA" >> "$DIR/backups"
if test -f "$DIR/hold-backup"; then
  : > "$DIR/backup-entered"
  n=0
  while ! test -f "$DIR/release-backup"; do
    n=$((n+1)); test "$n" -lt 200 || exit 44
    sleep 0.05
  done
fi
cat "$RELEASE/version"
''')
        (self.root / "compatible.sh").write_text('''set -eu
printf '%s %s\\n' "$SHA" "$PREV" >> "$DIR/compatibility"
test ! -e "$DIR/refuse-compatible"
''')

    def configure(self, check=True):
        command = lambda name: "sh " + shlex.quote(str(self.root / (name + ".sh")))
        values = {"REPO": str(self.repo), "BRANCH": "production", "DIR": str(self.app),
                  "ACTIVATE": command("activate"), "BACKUP": command("backup"),
                  "CHECK": command("check") if check else "", "COMPATIBLE": command("compatible"),
                  "KEEP_BACKUPS": "5", "GITHUB_TOKEN_FILE": "", "GITHUB_REPO": "",
                  "PATH": str(self.bin) + ":" + self.env["PATH"]}
        (self.etc / "apps.d" / "demo.conf").write_text("".join(f"{key}={shlex.quote(value)}\n" for key, value in values.items()))

    def inject(self, operation):
        # Semantic destinations, not incidental stage-directory names or mv flags.
        script = f'''#!{sys.executable}
import os, pathlib, subprocess, sys
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
root = pathlib.Path({str(self.root)!r})
app = root / "app"
op = {operation!r}
paths = [pathlib.Path(a) for a in args if not a.startswith("-")]
dest = paths[-1] if paths else None
archive = name == "git" and "archive" in args
fail = ((op == "archive" and archive) or
        (op == "extract" and name == "tar" and any("x" in a for a in args if a.startswith("-"))) or
        (op == "mkdir" and name == "mkdir" and str(app / "releases") in args) or
        (op == "release-mv" and name == "mv" and dest == app / "releases" / {self.candidate!r}) or
        (op == "backup-mv" and name == "mv" and dest is not None and dest.parent == app / "shared/backups/auto" and dest.suffix == ".tar") or
        (op == "pending-mv" and name == "mv" and dest == root / "state/demo/pending"))
real = {TOOLS!r}[name]
if fail:
    with (root / "injected").open("a") as receipt:
        receipt.write(op + " " + name + "\\n")
    # A complete valid tar with nonzero producer status exposes missing pipefail.
    if archive:
        result = subprocess.run([real, *args])
        if result.returncode:
            sys.exit(result.returncode)
    sys.exit(91)
os.execv(real, [real, *args])
'''
        for tool in TOOLS:
            path = self.bin / tool
            path.write_text(script)
            path.chmod(0o700)

    def start(self, *args):
        process = subprocess.Popen(["/bin/sh", str(ENGINE), *args], env=self.env,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
        self.processes.append(process)
        return process

    def finish(self, process, timeout=12):
        try:
            output, _ = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.fail(f"Engine exceeded bounded {timeout}s wait")
        return subprocess.CompletedProcess(process.args, process.returncode, output)

    def run_engine(self, *args):
        return self.finish(self.start(*(args or ("run", "demo"))))

    def cleanup_processes(self):
        # Kill the entire owned group, including a BACKUP child if an assertion failed.
        (self.app / "release-backup").touch()
        for process in self.processes:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.communicate(timeout=3)

    def lines(self, name):
        path = self.app / name
        return path.read_text().splitlines() if path.is_file() else []

    def state_text(self, name):
        path = self.state / name
        return path.read_text().strip() if path.is_file() else ""

    def current(self):
        return Path(os.readlink(self.app / "current")).name

    def assert_pre_activation_refusal(self, result):
        injected = self.root / "injected"
        detail = (f"exit={result.returncode}, current={self.current()}, accepted={self.state_text('accepted')}, "
                  f"injected={injected.read_text().strip() if injected.is_file() else 'none'}\n{result.stdout}")
        self.assertEqual(self.lines("activations"), [], "Unsafe ACTIVATE after a failed prerequisite:\n" + detail)
        self.assertNotEqual(result.returncode, 0, "Prerequisite failure reported as success:\n" + detail)
        self.assertEqual(self.current(), self.previous)
        self.assertEqual(self.lines("runtime"), [self.previous])

    def check_injected_refusal(self, operation):
        self.inject(operation)
        result = self.run_engine()
        self.assert_pre_activation_refusal(result)
        self.assertIn(operation, (self.root / "injected").read_text(), "Failure shim was not exercised")

    def test_archive_producer_failure_does_not_activate(self):
        self.check_injected_refusal("archive")

    def test_tar_extraction_failure_does_not_activate(self):
        self.check_injected_refusal("extract")

    def test_mkdir_failure_does_not_activate(self):
        self.check_injected_refusal("mkdir")

    def test_release_move_failure_does_not_activate(self):
        self.check_injected_refusal("release-mv")

    def test_backup_move_failure_does_not_activate(self):
        self.check_injected_refusal("backup-mv")

    def test_pending_state_move_failure_does_not_activate(self):
        self.check_injected_refusal("pending-mv")

    def test_receipt_persistence_failure_does_not_activate(self):
        receipt = self.app / "shared/receipts.log"
        receipt.unlink()
        receipt.mkdir()  # Deterministic write failure, even when the runner is root.
        self.assert_pre_activation_refusal(self.run_engine())

    def test_engine_owns_acceptance_and_receipts(self):
        result = self.run_engine()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.current(), self.candidate, "Successful ACTIVATE alone must not substitute for framework acceptance")
        self.assertEqual(self.state_text("accepted"), f"{self.candidate} {self.previous}")
        self.assertIn(f"autodeploy deployed={self.candidate} previous={self.previous}", "\n".join(self.lines("shared/receipts.log")))
        self.assertEqual(self.lines("checks"), [self.candidate])
        backups = list((self.app / "shared/backups/auto").glob("*.tar"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), "previous\n")
        self.assertFalse((self.state / "pending").exists())

    def test_candidate_check_failure_checks_rollback_before_accepting(self):
        (self.app / "reject-check").write_text(self.candidate + "\n")
        result = self.run_engine()
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.lines("activations"), [f"{self.candidate} {self.previous}", f"{self.previous} {self.candidate}"])
        self.assertEqual(self.lines("checks"), [self.candidate, self.previous], "Rollback must run its own release-specific CHECK")
        self.assertEqual(self.current(), self.previous)
        self.assertEqual(self.lines("runtime"), [self.previous])
        self.assertEqual(self.state_text("failed"), self.candidate)
        self.assertFalse((self.state / "pending").exists())
        self.assertIn(f"failed={self.candidate} rolled_back_to={self.previous}", "\n".join(self.lines("shared/receipts.log")))

    def test_rollback_check_failure_retains_durable_failure_and_pending(self):
        (self.app / "reject-check").write_text(f"{self.candidate}\n{self.previous}\n")
        result = self.run_engine()
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.state_text("failed"), self.candidate)
        self.assertTrue((self.state / "pending").is_file(), "Failed rollback CHECK must retain durable pending intent")
        self.assertIn(self.candidate, self.state_text("rollback-failed"))
        self.assertIn(self.previous, self.state_text("rollback-failed"))
        self.assertEqual(self.lines("checks"), [self.candidate, self.previous])
        before = self.lines("activations")
        self.assertNotEqual(self.run_engine().returncode, 0, "Unresolved rollback must refuse another automatic run")
        self.assertEqual(self.lines("activations"), before)

    def test_manual_rollback_runs_check_and_framework_acceptance(self):
        result = self.run_engine("rollback", "demo")
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.lines("checks"), [self.older], "Manual rollback must CHECK the selected previous release")
        self.assertEqual(self.current(), self.older)
        self.assertEqual(self.state_text("accepted"), f"{self.older} {self.previous}")
        self.assertTrue((self.state / "paused").exists())
        self.assertFalse((self.state / "pending").exists())

    def test_manual_rollback_check_failure_is_durable(self):
        (self.app / "reject-check").write_text(self.older + "\n")
        result = self.run_engine("rollback", "demo")
        self.assertNotEqual(result.returncode, 0, "Manual rollback falsely succeeded without a healthy CHECK:\n" + result.stdout)
        self.assertEqual(self.lines("checks"), [self.older])
        self.assertTrue((self.state / "pending").is_file())
        self.assertIn(self.older, self.state_text("rollback-failed"))
        self.assertEqual(self.current(), self.previous)

    def test_compatibility_refusal_does_not_activate(self):
        (self.app / "refuse-compatible").touch()
        self.assert_pre_activation_refusal(self.run_engine())
        self.assertEqual(self.state_text("failed"), self.candidate)

    def test_manual_rollback_compatibility_refusal_does_not_activate(self):
        (self.app / "refuse-compatible").touch()
        self.assert_pre_activation_refusal(self.run_engine("rollback", "demo"))

    def test_missing_check_does_not_activate(self):
        self.configure(check=False)
        self.assert_pre_activation_refusal(self.run_engine())

    def test_manual_rollback_missing_check_does_not_activate(self):
        self.configure(check=False)
        self.assert_pre_activation_refusal(self.run_engine("rollback", "demo"))

    def test_failed_candidate_suppressed_until_explicit_retry(self):
        (self.app / "reject-check").write_text(self.candidate + "\n")
        self.assertNotEqual(self.run_engine().returncode, 0)
        self.assertEqual(self.state_text("failed"), self.candidate)
        before = self.lines("activations")
        suppressed = self.run_engine()
        self.assertEqual(suppressed.returncode, 0, suppressed.stdout)
        self.assertEqual(self.lines("activations"), before, "Failed SHA was retried without authorization")
        (self.app / "reject-check").unlink()
        retry = self.run_engine("retry", "demo")
        self.assertEqual(retry.returncode, 0, retry.stdout)
        self.assertFalse((self.state / "failed").exists())
        result = self.run_engine()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(self.lines("activations"), before + [f"{self.candidate} {self.previous}"])
        self.assertEqual(self.current(), self.candidate, "Explicit retry must be framework-accepted after CHECK")

    def wait_for_backup(self, process):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if (self.app / "backup-entered").exists():
                return
            if process.poll() is not None:
                result = self.finish(process)
                self.fail("Production deployment exited before its required BACKUP: " + result.stdout)
            time.sleep(0.02)
        self.fail("Real deployment did not reach BACKUP within 8 seconds")

    def test_manual_and_automatic_deploy_share_lock_without_previous_drift(self):
        # Exercise both directions, not a synthetic flock holder or with-lock helper.
        for manual_holder in (False, True):
            previous = self.current()
            target = self.candidate if not manual_holder else self.commit("next-candidate")
            before = self.lines("activations")
            backup_before = self.lines("backups")
            for name in ("backup-entered", "release-backup"):
                (self.app / name).unlink(missing_ok=True)
            (self.app / "hold-backup").touch()
            args = ("deploy", "demo", target) if manual_holder else ("run", "demo")
            holder = self.start(*args)
            try:
                self.wait_for_backup(holder)
                contender_args = ("run", "demo") if manual_holder else ("deploy", "demo", target)
                contender = self.run_engine(*contender_args)
                self.assertIn(contender.returncode, (0, 75), "Manual/automatic lock contention must be supported, not an unknown command:\n" + contender.stdout)
                self.assertIn("already running", contender.stdout, "Contender did not report the common deployment lock")
                self.assertEqual(self.lines("activations"), before, "Contender activated during the owner's held BACKUP")
                self.assertEqual(self.lines("backups"), backup_before + [previous], "Contender entered BACKUP without common ownership")
                self.assertEqual(self.current(), previous)
                self.assertEqual(self.lines("runtime"), [previous])
            finally:
                (self.app / "release-backup").touch()
            result = self.finish(holder)
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertEqual(self.lines("activations"), before + [f"{target} {previous}"], "PREV drifted or a competing activation escaped the lock")
            self.assertEqual(self.current(), target)
            self.assertEqual(self.state_text("accepted"), f"{target} {previous}")
            self.assertFalse((self.state / "pending").exists())
            self.assertEqual(self.run_engine("deploy", "demo", target).returncode, 0)
            self.assertEqual(self.lines("activations"), before + [f"{target} {previous}"])


if __name__ == "__main__":
    print(f"ENGINE={ENGINE} SHA256={hashlib.sha256(ENGINE.read_bytes()).hexdigest()}", flush=True)
    unittest.main(verbosity=2)
