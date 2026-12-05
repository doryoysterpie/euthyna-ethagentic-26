from pathlib import Path
import json
import os
import shutil
import textwrap
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
MAC = "/" + "/".join(("Users", "fixture"))
LINUX = "/" + "/".join(("home", "fixture"))
WINDOWS = chr(92).join(("C:", "Users", "fixture"))


class ScanTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.repo = Path(folder.name)
        self.git("init", "-q")
        self.git("config", "user.name", "test")
        self.git("config", "user.email", "test@users.noreply.github.com")
        self.git("config", "commit.gpgSign", "false")
        self.first = self.commit("clean")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, stderr=subprocess.DEVNULL, text=True).strip()

    def commit(self, line):
        (self.repo / "sample").write_text(line + "\n")
        self.git("add", "sample")
        self.git("commit", "-qm", "Update the sample")
        return self.git("rev-parse", "HEAD")

    def scan(self, *refs):
        return subprocess.run([ROOT / "scripts/leak-scan", *refs], cwd=self.repo, capture_output=True, text=True)

    def refused(self, line, kind):
        self.commit(line)
        self.commit("clean again")
        result = self.scan(self.first + "..HEAD")
        self.assertEqual(result.returncode, 1, "intermediate commit accepted")
        self.assertEqual(result.stderr.strip(), "leak-scan: added line contains " + kind)

    def test_clean(self):
        self.commit("person@users.noreply.github.com and noreply@github.com")
        result = self.scan(self.first + "..HEAD")
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "leak-scan: checked 1 commits"))

    def test_mac(self):
        self.refused(MAC, "home directory")

    def test_linux(self):
        self.refused(LINUX, "home directory")

    def test_windows(self):
        self.refused(WINDOWS, "home directory")

    def test_email(self):
        self.refused("person" + "@" + "example.org", "email address")

    def test_hostname(self):
        self.refused("station" + ".local", "local hostname")

    def test_refusal_codes_and_lowercase_route(self):
        self.commit("['FEE_MISMATCH@acceptance.agreedFee', 'LINK_MISMATCH@receipt.acceptanceHash'] " + MAC.lower())
        self.assertEqual(self.scan("HEAD^!").returncode, 0, "public notation or route refused")

    def test_real_domain_after_refusal_subject(self):
        self.refused("FEE_MISMATCH" + "@" + "acceptance.agreedFee.org", "email address")

    def test_escaped_paths(self):
        for value in [MAC.replace("/", chr(92) + "/"), MAC.replace("/", "%2F"),
                      MAC.replace("/", chr(92) + "u002f"), WINDOWS.replace(chr(92), "%5C")]:
            with self.subTest(spelling=value == MAC):
                self.commit(value)
                self.assertEqual(self.scan("HEAD^!").returncode, 1, "encoded local path accepted")

    def test_commit_message(self):
        self.git("commit", "--allow-empty", "-qm", "Record " + MAC)
        result = self.scan("HEAD^!")
        self.assertEqual(result.stderr.strip(), "leak-scan: commit message contains home directory")

    def test_commit_identities(self):
        for role in ["author", "committer"]:
            with self.subTest(role=role):
                env = {**os.environ, "GIT_" + role.upper() + "_EMAIL": "tester" + "@" + "example.org"}
                subprocess.run(["git", "commit", "--allow-empty", "-qm", "Update sample"], cwd=self.repo, env=env, check=True)
                result = self.scan("HEAD^!")
                self.assertEqual(result.stderr.strip(), "leak-scan: " + role + " email must use GitHub noreply")

    def rebased_push(self, bad_local_author=False):
        self.git("init", "--bare", "-q", "remote.git")
        self.git("remote", "add", "origin", str(self.repo / "remote.git"))
        self.git("push", "-q", "origin", "HEAD:refs/heads/topic")
        self.git("checkout", "-qb", "upstream")
        address = "fixture" + "@" + "example.org"
        self.git("commit", "--allow-empty", "-qm", "Update base", "--author", f"Fixture <{address}>")
        self.git("push", "-q", "origin", "upstream")
        self.git("checkout", "-qb", "topic", self.first)
        author = ["--author", f"Fixture <{address}>"] if bad_local_author else []
        self.git("commit", "--allow-empty", "-qm", "Update topic", *author)
        self.git("rebase", "origin/upstream")
        (self.repo / "scripts").mkdir()
        for name in ("leak-scan", "privacy-rules.json"):
            shutil.copy(ROOT / "scripts" / name, self.repo / "scripts")
        self.git("config", "core.hooksPath", str(ROOT / ".githooks"))
        result = subprocess.run(["git", "push", "origin", "topic"], cwd=self.repo, capture_output=True, text=True)
        return result, self.git("ls-remote", "origin", "refs/heads/topic").split()[0]

    def test_rebased_push_accepts_published_author(self):
        result, published = self.rebased_push()
        self.assertEqual(result.returncode, 0, "published author refused")
        self.assertIn("leak-scan: checked 2 commits", result.stdout + result.stderr)
        self.assertEqual(published, self.git("rev-parse", "topic"))

    def test_rebased_push_refuses_unpublished_author(self):
        result, published = self.rebased_push(bad_local_author=True)
        self.assertNotEqual(result.returncode, 0, "unpublished author accepted")
        self.assertIn("leak-scan: author email must use GitHub noreply", result.stderr)
        self.assertEqual(published, self.first)

    def test_root_diff(self):
        self.git("config", "log.showRoot", "false")
        self.git("checkout", "--orphan", "root-check")
        self.commit(MAC)
        self.assertEqual(self.scan("HEAD").returncode, 1, "root addition accepted")

    def test_rename_diff(self):
        self.git("config", "diff.renames", "true")
        self.commit(MAC)
        self.git("mv", "sample", "renamed")
        self.git("commit", "-qm", "Rename sample")
        self.assertEqual(self.scan("HEAD^!").returncode, 1, "renamed payload accepted")

    def test_workflow_checks_tip_on_new_main(self):
        self.git("checkout", "-q", "-B", "main")
        tip = self.commit(MAC)
        self.git("update-ref", "refs/remotes/origin/main", tip)
        result = self.workflow(tip)
        self.assertEqual(result.returncode, 1, "workflow accepted an unscanned tip")
        self.assertIn("leak-scan: added line contains home directory", result.stderr)

    def workflow(self, tip, base=""):
        source = (ROOT / ".github/workflows/leak-scan.yml").read_text()
        step = source.split("name: Check every commit", 1)[1].split("run: |", 1)[1].split("      - ", 1)[0]
        (self.repo / "scripts").mkdir()
        for f in ["leak-scan", "privacy-rules.json"]:
            if (ROOT / "scripts" / f).exists():
                shutil.copy(ROOT / "scripts" / f, self.repo / "scripts")
        return subprocess.run(["bash", "-eu", "-c", textwrap.dedent(step)], cwd=self.repo, capture_output=True, text=True,
                                env={**os.environ, "TIP":tip, "BASE":base, "BEFORE":"0"*40})

    def test_pr_checks_identity_even_if_head_is_published(self):
        self.git("update-ref", "refs/remotes/origin/main", self.first)
        address = "fixture" + "@" + "example.org"
        self.git("commit", "--allow-empty", "-qm", "Update topic", "--author", f"Fixture <{address}>")
        tip = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/topic", tip)
        result = self.workflow(tip, self.first)
        self.assertEqual(result.returncode, 1, "published PR author accepted")
        self.assertIn("leak-scan: author email must use GitHub noreply", result.stderr)

    def test_pr_scans_lines_below_pr_base(self):
        self.git("update-ref", "refs/remotes/origin/main", self.first)
        base = self.commit(MAC)
        self.git("update-ref", "refs/remotes/origin/base", base)
        result = self.workflow(self.commit("clean again"), base)
        self.assertEqual(result.returncode, 1, "published content skipped")
        self.assertIn("leak-scan: added line contains home directory", result.stderr)

    def test_push_workflow_accepts_all_branches(self):
        workflow = (ROOT / ".github/workflows/leak-scan.yml").read_text()
        triggers = workflow.split("on:\n", 1)[1].split("permissions:", 1)[0]
        self.assertRegex(triggers, r"(?m)^  push:\s*$(?!\n    )", "branch-restricted push trigger")

    def test_prepare_preserves_existing_hook(self):
        (self.repo / "scripts").mkdir()
        for f in (ROOT / "scripts").glob("prepare-hooks.*"):
            shutil.copy(f, self.repo / "scripts")
        self.git("config", "core.hooksPath", "existing-hooks")
        command = json.loads((ROOT / "package.json").read_text())["scripts"]["prepare"]
        result = subprocess.run(command, shell=True, cwd=self.repo, capture_output=True, text=True)
        self.assertEqual(self.git("config", "core.hooksPath"), "existing-hooks", "existing hook disabled")
        self.assertNotEqual(result.returncode, 0, "missing leak hook accepted")
        self.assertIn("core.hooksPath", result.stderr)

    def test_prepare_requires_a_hook_directory(self):
        bin_dir = self.repo / "bin"
        bin_dir.mkdir()
        git_stub = bin_dir / "git"
        git_stub.write_text("#!/bin/sh\ncase \"$1\" in config) [ \"$2\" != --get ];; rev-parse) exit 0;; esac\n")
        git_stub.chmod(0o755)
        result = subprocess.run(["node", ROOT / "scripts/prepare-hooks.mjs"], cwd=self.repo, capture_output=True, text=True,
                                env={**os.environ, "PATH":str(bin_dir) + os.pathsep + os.environ["PATH"]})
        self.assertEqual(result.returncode, 1, "empty hooks directory accepted")
        self.assertEqual(result.stderr.strip(), "could not locate Git hooks")

    def test_prepare_preserves_default_hook(self):
        hook = self.repo / ".git/hooks/pre-push"
        hook.write_text("#!/bin/sh\nexit 0\n")
        hook.chmod(0o755)
        result = subprocess.run(["node", ROOT / "scripts/prepare-hooks.mjs"], cwd=self.repo, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0, "default hook disabled")
        self.assertIn("core.hooksPath", result.stderr)
        self.assertEqual(subprocess.run(["git", "config", "--local", "--get", "core.hooksPath"],
                                       cwd=self.repo, capture_output=True).returncode, 1)

    def test_existing_branch_update(self):
        self.check_push("base")

    def test_pre_push_refuses_an_earlier_commit(self):
        self.check_push("check")

    def check_push(self, branch):
        bare = self.repo / "remote.git"
        self.git("init", "--bare", "-q", str(bare))
        self.git("push", str(bare), "HEAD:refs/heads/base")
        (self.repo / "scripts").mkdir()
        for f in ["leak-scan", "privacy-rules.json"]:
            if (ROOT / "scripts" / f).exists():
                shutil.copy(ROOT / "scripts" / f, self.repo / "scripts")
        self.git("config", "core.hooksPath", str(ROOT / ".githooks"))
        self.commit(MAC)
        self.commit("clean again")
        result = subprocess.run(["git", "push", str(bare), "HEAD:refs/heads/" + branch], cwd=self.repo, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0, "unclean outgoing commit accepted")
        self.assertIn("pre-push: outgoing commit check failed", result.stderr)
        self.assertIn("leak-scan: added line contains home directory", result.stderr)
        self.assertNotIn(MAC, result.stderr)
        target = self.git("ls-remote", str(bare), "refs/heads/" + branch)
        self.assertEqual(target.split()[0] if target else "", self.first if branch == "base" else "")


if __name__ == "__main__":
    unittest.main()
