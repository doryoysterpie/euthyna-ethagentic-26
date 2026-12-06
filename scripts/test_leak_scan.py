from pathlib import Path
import json
import os
import shutil
import yaml
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
MAC = "/" + "/".join(("Users", "fixture"))
LINUX = "/" + "/".join(("home", "fixture"))
WINDOWS = chr(92).join(("C:", "Users", "fixture"))


def scan_step(workflow):
    if workflow.get("on") != {"push": "", "pull_request": ""}:
        raise ValueError("required workflow triggers")
    job = workflow["jobs"]["scan"]
    required = ["Check every commit", "Exercise the leak gates", "Build the services image"]
    if "if" in job or job.get("continue-on-error", "false") != "false":
        raise ValueError("required scan job")
    commands = {}
    for name in required:
        steps = [s for s in job["steps"] if s.get("name") == name]
        if len(steps) != 1 or "if" in steps[0] or steps[0].get("continue-on-error", "false") != "false":
            raise ValueError("required step " + name)
        commands[name] = steps[0].get("run", "").strip()
    if commands["Build the services image"] != "docker build --file docker/Dockerfile ." or commands["Exercise the leak gates"] != "python3 -B -m unittest discover -s scripts -p 'test_leak_scan.py'":
        raise ValueError("required image and test commands")
    script = commands["Check every commit"]
    if script != "bash scripts/check-published-commits":
        raise ValueError("required scan command or exit status")
    return script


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
        self.commit("['FEE_MISMATCH@acceptance.agreedFee', 'LINK_MISMATCH@receipt.acceptanceHash'] " + '/home/' + ':id')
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

    def workflow(self, tip, base="", before="0"*40):
        source = (ROOT / ".github/workflows/leak-scan.yml").read_text()
        step = scan_step(yaml.load(source, Loader=yaml.BaseLoader))
        (self.repo / "scripts").mkdir()
        for f in ["leak-scan", "privacy-rules.json"]:
            if (ROOT / "scripts" / f).exists():
                shutil.copy(ROOT / "scripts" / f, self.repo / "scripts")
        shutil.copy(ROOT / "scripts/check-published-commits", self.repo / "scripts")
        return subprocess.run(["bash", "-eu", "-c", step], cwd=self.repo, capture_output=True, text=True,
                                env={**os.environ, "TIP":tip, "BASE":base, "BEFORE":before})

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
        scan_step(yaml.load(workflow, Loader=yaml.BaseLoader))

    def test_hook_refuses_both_local_names(self):
        self.git("config", "user.name", "commit-sample")
        bare = self.repo / "remote.git"
        self.git("init", "--bare", "-q", str(bare))
        self.git("push", str(bare), "HEAD:refs/heads/main")
        scripts = self.repo / "scripts"
        scripts.mkdir()
        for name in ["leak-scan", "privacy-rules.json"]:
            shutil.copy(ROOT / "scripts" / name, scripts)
        self.git("config", "core.hooksPath", str(ROOT / ".githooks"))
        (self.repo / "sitecustomize.py").write_text(
            "import pwd, types\npwd.getpwuid = lambda uid: types.SimpleNamespace(pw_name='os-sample')\n")
        for label in ["commit-sample", "os-sample"]:
            with self.subTest(source=label.split("-")[0]):
                self.git("reset", "-q", "--hard", self.first)
                self.commit(label)
                result = subprocess.run(["git", "push", str(bare), "HEAD:refs/heads/sample"], cwd=self.repo,
                    env={**os.environ, "PYTHONPATH": str(self.repo)}, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0, "local name accepted")
                self.assertIn("added line contains local account name", result.stderr)
                self.assertNotIn(label, result.stderr)

    def test_origin_limits_the_public_owner_exception(self):
        owner = "sample-" + self.first[:8]
        project = "euthyna-ethagentic-26"
        repo = "https://github.com/" + owner + "/" + project
        pages = "https://" + owner + ".github.io/" + project
        scripts = self.repo / "scripts"
        scripts.mkdir()
        for name in ["leak-scan", "privacy-rules.json"]:
            shutil.copy(ROOT / "scripts" / name, scripts)
        hook = ROOT / ".githooks/pre-push"
        for label, origin, line, allowed in [
            ("repository", repo + ".git", repo, True),
            ("pages", repo + ".git", pages, True),
            ("auditor", repo + ".git", "[read](" + pages + "/auditor/)", True),
            ("pull request", repo + ".git", "[run](" + repo + "/pull/20)", True),
            ("mixed case", repo.upper(), repo.upper() + "]", True),
            ("quotes and spaces", repo, "'" + pages + "' " + repo + " ", True),
            ("SSH", "git" + "@github.com:" + owner + "/" + project + ".git", pages, True),
            ("plain name", repo, owner.upper(), False),
            ("another repository", repo, repo.replace(project, "other"), False),
            ("longer hostname", repo, pages.replace(".io/", ".io.example.com/"), False),
            ("longer repository", repo, repo + "-copy", False),
            ("missing origin", None, pages, False),
            ("unrelated origin", repo + "-copy", pages, False),
            ("embedded prefix", repo, "word" + pages, False),
            ("repeated owner", repo, pages + "/" + owner, False),
            ("unlisted delimiter", repo, repo + "?page=1", False),
        ]:
            with self.subTest(case=label):
                tip = self.commit(label + " " + line)
                if "origin" in self.git("remote").splitlines():
                    self.git("remote", "remove", "origin")
                if origin is not None:
                    self.git("remote", "add", "origin", origin)
                env = {**os.environ, "GIT_CONFIG_COUNT": "1",
                       "GIT_CONFIG_KEY_0": "user.name", "GIT_CONFIG_VALUE_0": owner}
                parent = self.git("rev-parse", tip + "^")
                update = f"refs/heads/example {tip} refs/heads/example {parent}\n"
                result = subprocess.run([hook, "origin", "."], input=update, cwd=self.repo, env=env,
                                        capture_output=True, text=True)
                if allowed:
                    self.assertEqual(result.returncode, 0, "approved public link refused")
                else:
                    self.assertNotEqual(result.returncode, 0, "unapproved name accepted")
                    self.assertIn("added line contains local account name", result.stderr)
                self.assertNotIn(owner, result.stdout + result.stderr)

    def test_three_more_home_spellings(self):
        for i, value in enumerate([MAC.lower(), "~" + "fixture", "/" + "root" + "/run"]):
            with self.subTest(form=i):
                self.commit(value)
                result = self.scan("HEAD^!")
                self.assertEqual(result.stderr.strip(), "leak-scan: added line contains home directory", "home spelling accepted")

    def test_public_syntax(self):
        for label, value in [
            ("shared directory", "/" + "Users" + "/Shared/report"),
            ("runner directory", "/" + "home" + "/runner/work"),
            ("route", "/" + "home" + "/:id"),
            ("text fence", "~" * 3 + "text"),
            ("property", "run(flags, values." + "local)"),
            ("SSH remote", "git" + "@" + "github.com:org/repo"),
            ("URL user info", "https://user:sample" + "@" + "rpc.test/path"),
            ("example authority", "https://example:example" + "@" + "example.org/path"),
        ]:
            with self.subTest(label=label):
                self.commit(value)
                self.assertEqual(self.scan("HEAD^!").returncode, 0, label + " was refused")

    def test_similar_private_values(self):
        for value, kind in [
            ("/" + "Users" + "/SharedWork/file", "home directory"),
            ("/" + "home" + "/runner-one/work", "home directory"),
            ("https://values." + "local/status", "local hostname"),
            ("git" + "@" + "github.com", "email address"),
            ("sample" + "@" + "rpc.test", "email address"),
        ]:
            with self.subTest(kind=kind):
                self.commit(value)
                self.assertIn(kind, self.scan("HEAD^!").stderr, "private value accepted")

    def test_push_checks_identity_on_published_commits(self):
        address = "sample" + "@" + "example.org"
        self.git("commit", "--allow-empty", "-qm", "Update topic", "--author", f"Sample <{address}>")
        tip = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/topic", tip)
        result = self.workflow(tip, before=self.first)
        self.assertIn("author email must use GitHub noreply", result.stderr, "push identity skipped")

    def test_opt_in_installs_and_checks_the_hook(self):
        folder = self.repo / ".githooks"
        folder.mkdir()
        hook = folder / "pre-push"
        shutil.copy(ROOT / ".githooks/pre-push", hook)
        env = {**os.environ, "INSTALL_LEAK_HOOKS": "1"}
        args = ["node", ROOT / "scripts/prepare-hooks.mjs"]
        subprocess.run(args, cwd=self.repo, env=env, capture_output=True, check=True)
        self.assertEqual(self.git("config", "core.hooksPath"), ".githooks")
        hook.unlink()
        result = subprocess.run(args, cwd=self.repo, env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0, "missing configured hook accepted")

    def test_prepare_without_opt_in(self):
        self.git("config", "core.hooksPath", "existing-hooks")
        env = os.environ.copy()
        env.pop("INSTALL_LEAK_HOOKS", None)
        r = subprocess.run(["node", ROOT / "scripts/prepare-hooks.mjs"], cwd=self.repo, env=env, capture_output=True)
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, b"", b""), "public install touched hooks")
        self.assertEqual(self.git("config", "core.hooksPath"), "existing-hooks")

    def test_image_install_has_prepare_script(self):
        script = json.loads((ROOT / "package.json").read_text())["scripts"]["prepare"].split()[-1]
        stages = (ROOT / "docker/Dockerfile").read_text().split("FROM base")
        for stage in stages[1:]:
            before, separator, _ = stage.partition("RUN pnpm install")
            self.assertTrue(separator)
            self.assertIn(f"COPY {script} {script}", before, "prepare script missing from image")
        r = subprocess.run(["node", ROOT / script], cwd=self.repo.parent, env={**os.environ,"INSTALL_LEAK_HOOKS":"1"}, capture_output=True)
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0,b"",b""))

    def test_workflow_rejects_skipped_checks(self):
        for fault in ["delete", "disable", "ignore", "trigger", "hide"]:
            with self.subTest(fault=fault):
                source = (ROOT / ".github/workflows/leak-scan.yml").read_text()
                workflow = yaml.load(source, Loader=yaml.BaseLoader)
                steps = workflow["jobs"]["scan"]["steps"]
                step = next(s for s in steps if s.get("name") == "Check every commit")
                if fault == "delete": steps.remove(step)
                if fault == "disable": step["if"] = "false"
                if fault == "ignore": step["continue-on-error"] = "true"
                if fault == "trigger": del workflow["on"]["pull_request"]
                if fault == "hide": step["run"] += "\nexit 0\n"
                with self.assertRaisesRegex(ValueError, "required"):
                    scan_step(workflow)

    def test_prepare_preserves_existing_hook(self):
        (self.repo / "scripts").mkdir()
        for f in (ROOT / "scripts").glob("prepare-hooks.*"):
            shutil.copy(f, self.repo / "scripts")
        self.git("config", "core.hooksPath", "existing-hooks")
        command = json.loads((ROOT / "package.json").read_text())["scripts"]["prepare"]
        result = subprocess.run(command, shell=True, env={**os.environ,"INSTALL_LEAK_HOOKS":"1"}, cwd=self.repo, capture_output=True, text=True)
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
                                env={**os.environ, "INSTALL_LEAK_HOOKS":"1", "PATH":str(bin_dir) + os.pathsep + os.environ["PATH"]})
        self.assertEqual(result.returncode, 1, "empty hooks directory accepted")
        self.assertEqual(result.stderr.strip(), "could not locate Git hooks")

    def test_prepare_preserves_default_hook(self):
        hook = self.repo / ".git/hooks/pre-push"
        hook.write_text("#!/bin/sh\nexit 0\n")
        hook.chmod(0o755)
        result = subprocess.run(["node", ROOT / "scripts/prepare-hooks.mjs"], env={**os.environ,"INSTALL_LEAK_HOOKS":"1"}, cwd=self.repo, capture_output=True, text=True)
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
