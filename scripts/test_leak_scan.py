from pathlib import Path
import shutil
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

    def test_pre_push_refuses_an_earlier_commit(self):
        bare = self.repo / "remote.git"
        self.git("init", "--bare", "-q", str(bare))
        self.git("push", str(bare), "HEAD:refs/heads/base")
        (self.repo / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/leak-scan", self.repo / "scripts")
        self.git("config", "core.hooksPath", str(ROOT / ".githooks"))
        self.commit(MAC)
        self.commit("clean again")
        result = subprocess.run(["git", "push", str(bare), "HEAD:refs/heads/check"], cwd=self.repo, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0, "unclean outgoing commit accepted")
        self.assertIn("pre-push: outgoing commit check failed", result.stderr)
        self.assertIn("leak-scan: added line contains home directory", result.stderr)
        self.assertNotIn(MAC, result.stderr)
        self.assertEqual(self.git("ls-remote", str(bare), "refs/heads/check"), "")


if __name__ == "__main__":
    unittest.main()
