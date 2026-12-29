import argparse
import contextlib
import datetime
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import platform
import pwd
import re
import shlex
import shutil
import stat
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.error
from unittest import mock
from types import SimpleNamespace


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
DEVELOPMENT = ("typescript", "oxlint", "@types/bun")


REPOSITORY = pathlib.Path(sys.argv[1]).resolve().parents[2]


def load_packager():
    specification = importlib.util.spec_from_file_location("packager", pathlib.Path(sys.argv[1]).with_name("package.py"))
    packager = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(packager)
    packager.RUNNER_PLUGINS = ()
    packager.RUNNER_DEPENDENCIES = ("adapter", "media")
    packager.check_imports = mock.Mock()
    return packager


def synthetic_source(source):
    for name in release.REQUIRED:
        path = source / name.removeprefix("app/")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"synthetic package file")
    (source / "mise.toml").write_bytes((REPOSITORY / "mise.toml").read_bytes())
    for name in ("adapter", "media"):
        (source / "node_modules" / name).mkdir(parents=True, exist_ok=True)
        (source / "node_modules" / name / "package.json").write_text(json.dumps({"name": name, "version": "1.0.0"}))
    manifest = {"dependencies": {"adapter": "1.0.0", "media": "1.0.0"}, "devDependencies": {name: "1.0.0" for name in DEVELOPMENT}}
    (source / "package.json").write_text(json.dumps(manifest))


class ReleaseVerification(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-release-test-")
        self.root = pathlib.Path(self.temporary.name)
        self.private = self.root / "signing.pem"
        self.key = self.root / "release.pub"
        self.openssl("genpkey", "-algorithm", "ED25519", "-out", str(self.private))
        self.openssl("pkey", "-in", str(self.private), "-pubout", "-out", str(self.key))
        self.artifact = self.root / "artifact.tar"
        self.manifest = self.root / "manifest.json"
        self.signature = self.root / "manifest.sig"
        self.archive()
        self.sign()

    def test_packaged_launcher_targets_are_validated_and_archived(self):
        packager = load_packager()
        for index, target in enumerate(("adapter/dist/cli.js", "adapter/.hidden/cli.js", "adapter/dist/cli!.js")):
            with self.subTest(target=target):
                source = self.root / ("source-" + str(index))
                synthetic_source(source)
                executable = source / "node_modules" / target
                executable.parent.mkdir(parents=True, exist_ok=True)
                executable.write_bytes(b"#!/usr/bin/env node\n")
                launcher = source / "node_modules/.bin/adapter"
                launcher.parent.mkdir(parents=True, exist_ok=True)
                launcher.symlink_to(executable)
                runtime = self.root / ("bun-" + str(index))
                runtime.write_bytes(b"synthetic Bun runtime")
                output = self.root / ("package-" + str(index))
                arguments = argparse.Namespace(source=source, bun=runtime, version="1.2.3", platform={"x86_64":"linux-x64","aarch64":"linux-arm64"}[platform.machine()], output=output, mise=None, gh=None)
                with mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(stdout=b"1.4.4\n")), mock.patch.object(packager, "install_production", return_value=source / "node_modules"), mock.patch.object(packager.release, "download_mise", return_value=b"\x7fELFsynthetic-mise"), mock.patch.object(packager.release, "download_gh", return_value=b"\x7fELFsynthetic-gh"), mock.patch.object(packager.release, "download_rulecheck", return_value={"rulecheck": b"\x7fELFsynthetic-rulecheck", "rulecheck-evaluator": b"\x7fELFsynthetic-evaluator"}):
                    if index == 0:
                        packager.pack(arguments)
                        members = release.inspect_archive(output / "artifact.tar")
                        self.assertIn("app/node_modules/" + target, members)
                        self.assertEqual(members["bin/paws-runner"].mode, 0o755)
                        self.assertEqual(members["bin/mise"].mode, 0o755)
                        with tarfile.open(output / "artifact.tar") as archive:
                            self.assertEqual(archive.extractfile("bin/paws-runner").read(), release.RUNNER_LAUNCHER)
                            adapter = archive.extractfile("app/node_modules/.bin/adapter").read().decode()
                            self.assertIn("exec /opt/paws-runner/bin/bun --no-env-file '/opt/paws-runner/node_modules/" + target, adapter)
                            self.assertNotIn("/usr/bin/node", adapter)
                    else:
                        with self.assertRaises(ValueError):
                            packager.pack(arguments)

    def test_dependency_files_with_unsafe_names_are_left_out(self):
        packager = load_packager()
        source = self.root / "source-unsafe"
        synthetic_source(source)
        fixture = source / "node_modules/media/test/fixtures/av01,aac.avi"
        fixture.parent.mkdir(parents=True, exist_ok=True)
        fixture.write_bytes(b"fixture")
        (source / "node_modules/media/odd dir").mkdir()
        (source / "node_modules/media/odd dir/file.js").write_bytes(b"fixture")
        (source / "node_modules/media/index.js").write_bytes(b"module")
        runtime = self.root / "bun-unsafe"
        runtime.write_bytes(b"synthetic Bun runtime")
        output = self.root / "package-unsafe"
        arguments = argparse.Namespace(source=source, bun=runtime, version="1.2.3", platform={"x86_64":"linux-x64","aarch64":"linux-arm64"}[platform.machine()], output=output, mise=None, gh=None)
        with mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(stdout=b"1.4.4\n")), mock.patch.object(packager, "install_production", return_value=source / "node_modules"), mock.patch.object(packager.release, "download_mise", return_value=b"\x7fELFsynthetic-mise"), mock.patch.object(packager.release, "download_gh", return_value=b"\x7fELFsynthetic-gh"), mock.patch.object(packager.release, "download_rulecheck", return_value={"rulecheck": b"\x7fELFsynthetic-rulecheck", "rulecheck-evaluator": b"\x7fELFsynthetic-evaluator"}):
            packager.pack(arguments)
        members = release.inspect_archive(output / "artifact.tar")
        self.assertIn("app/node_modules/media/index.js", members)
        self.assertFalse(any("av01" in name or "odd" in name for name in members))
        (source / "src/bad,name.ts").write_bytes(b"source")
        with mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(stdout=b"1.4.4\n")), mock.patch.object(packager, "install_production", return_value=source / "node_modules"), mock.patch.object(packager.release, "download_mise", return_value=b"\x7fELFsynthetic-mise"), mock.patch.object(packager.release, "download_gh", return_value=b"\x7fELFsynthetic-gh"), mock.patch.object(packager.release, "download_rulecheck", return_value={"rulecheck": b"\x7fELFsynthetic-rulecheck", "rulecheck-evaluator": b"\x7fELFsynthetic-evaluator"}):
            with self.assertRaises(ValueError):
                packager.pack(argparse.Namespace(**{**vars(arguments), "output": self.root / "package-unsafe-src"}))

    def test_production_install_runs_the_pinned_bun_apart_from_the_checkout(self):
        packager = load_packager()
        source = self.root / "source-install"
        synthetic_source(source)
        (source / "bun.lock").write_bytes(b"synthetic lockfile")
        workspace = self.root / "install-workspace"
        workspace.mkdir()
        calls = []
        def run(arguments, **options):
            calls.append((arguments, options))
            return SimpleNamespace(returncode=0, stderr=b"")
        with mock.patch.object(packager.subprocess, "run", side_effect=run):
            self.assertEqual(packager.install_production(pathlib.Path("/pinned/bun"), source, workspace), workspace / "node_modules")
        self.assertEqual(calls[0][0], ["/pinned/bun", "install", "--frozen-lockfile", "--production"])
        self.assertEqual(calls[0][1]["cwd"], workspace)
        self.assertNotEqual(calls[0][1]["cwd"], source)
        self.assertEqual((workspace / "package.json").read_bytes(), (source / "package.json").read_bytes())
        self.assertEqual((workspace / "bun.lock").read_bytes(), b"synthetic lockfile")
        (self.root / "install-failed").mkdir()
        with mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(returncode=1, stderr=b"lockfile had changes")):
            with self.assertRaisesRegex(ValueError, "Production dependency install failed: lockfile had changes"):
                packager.install_production(pathlib.Path("/pinned/bun"), source, self.root / "install-failed")

    def test_packed_dependencies_are_production_glibc_packages_only(self):
        packager = load_packager()
        source = self.root / "source-production"
        synthetic_source(source)
        (source / "node_modules/only-in-checkout").mkdir()
        (source / "node_modules/only-in-checkout/index.js").write_bytes(b"tested checkout only")
        production = self.root / "production/node_modules"
        shutil.copytree(source / "node_modules", production, symlinks=True)
        shutil.rmtree(production / "only-in-checkout")
        arch = release.ARCHITECTURE[0]
        for name in (
            f"@anthropic-ai/claude-agent-sdk-linux-{arch}-musl/claude",
            f"@oxlint/binding-linux-{arch}-musl/package.json",
            f"lightningcss-linux-{arch}-musl/lightningcss.node",
            "media/node_modules/helper-linux-musl/index.js",
            "media/index.js",
            "typescript/bin/tsc",
            "oxlint/package.json",
            "@types/bun/index.d.ts",
        ):
            (production / name).parent.mkdir(parents=True, exist_ok=True)
            (production / name).write_bytes(b"#!/usr/bin/env node\n")
        (production / "media/package.json").write_text(json.dumps({"name": "media", "dependencies": {"left-pad": "1.0.0"}, "devDependencies": {"typescript": "1.0.0"}}))
        (production / ".bin").mkdir(exist_ok=True)
        (production / ".bin/tsc").symlink_to("../typescript/bin/tsc")
        runtime = self.root / "bun-production"
        runtime.write_bytes(b"synthetic Bun runtime")
        arguments = argparse.Namespace(source=source, bun=runtime, version="1.2.3", platform={"x86_64":"linux-x64","aarch64":"linux-arm64"}[platform.machine()], output=self.root / "package-production", mise=None, gh=None)
        def patches():
            return mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(stdout=b"1.4.4\n")), mock.patch.object(packager, "install_production", return_value=production), mock.patch.object(packager.release, "download_mise", return_value=b"\x7fELFsynthetic-mise"), mock.patch.object(packager.release, "download_gh", return_value=b"\x7fELFsynthetic-gh"), mock.patch.object(packager.release, "download_rulecheck", return_value={"rulecheck": b"\x7fELFsynthetic-rulecheck", "rulecheck-evaluator": b"\x7fELFsynthetic-evaluator"})
        first, second, third, fourth, fifth = patches()
        with first, second, third, fourth, fifth:
            packager.pack(arguments)
        members = release.inspect_archive(self.root / "package-production/artifact.tar")
        self.assertLessEqual(release.REQUIRED, members.keys())
        self.assertFalse(any(name.startswith("app/node_modules/@agentclientprotocol/claude-agent-acp/") for name in members))
        self.assertIn("app/node_modules/media/index.js", members)
        packages = {name for member in members if member.startswith("app/node_modules/") for name in packager.package_names(tuple(member.removeprefix("app/node_modules/").split("/")))}
        self.assertEqual({name for name in packages if name.endswith("-musl")}, set())
        self.assertEqual(packages & set(DEVELOPMENT), set())
        self.assertNotIn("app/node_modules/.bin/tsc", members)
        self.assertFalse(any("only-in-checkout" in name for name in members))
        (production / "media/package.json").write_text(json.dumps({"name": "media", "dependencies": {"typescript": "1.0.0"}}))
        first, second, third, fourth, fifth = patches()
        with first, second, third, fourth, fifth:
            with self.assertRaisesRegex(ValueError, "needs a development dependency: typescript"):
                packager.pack(argparse.Namespace(**{**vars(arguments), "output": self.root / "package-production-hard"}))

    def test_mise_is_pinned_for_both_architectures(self):
        self.assertRegex(release.MISE_VERSION, r"\A[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,4}\Z")
        self.assertEqual(set(release.MISE_SHA256), {"linux-x64", "linux-arm64"})
        for platform_name, digest in release.MISE_SHA256.items():
            self.assertRegex(digest, r"\A[0-9a-f]{64}\Z")
            self.assertEqual(release.mise_url(platform_name), f"https://github.com/jdx/mise/releases/download/v{release.MISE_VERSION}/mise-v{release.MISE_VERSION}-{platform_name}")
        with self.assertRaises(ValueError):
            release.mise_url("linux-other")

    def test_mise_with_a_wrong_checksum_fails_the_download(self):
        class Response(io.BytesIO):
            def __enter__(self):
                return self
            def __exit__(self, *_):
                return False
        requested = []
        def opener(url, timeout):
            requested.append(url)
            return Response(b"not the pinned mise")
        for platform_name in ("linux-x64", "linux-arm64"):
            with self.subTest(platform=platform_name):
                with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                    release.download_mise(platform_name, opener)
        self.assertEqual(requested, [release.mise_url("linux-x64"), release.mise_url("linux-arm64")])

    def test_mise_with_a_wrong_checksum_fails_the_package_build(self):
        packager = load_packager()
        source = self.root / "source-mise"
        synthetic_source(source)
        runtime = self.root / "bun-mise"
        runtime.write_bytes(b"synthetic Bun runtime")
        mise = self.root / "mise-tampered"
        mise.write_bytes(b"\x7fELFtampered mise")
        arguments = argparse.Namespace(source=source, bun=runtime, version="1.2.3", platform={"x86_64":"linux-x64","aarch64":"linux-arm64"}[platform.machine()], output=self.root / "package-mise", mise=mise, gh=None)
        with mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(stdout=b"1.4.4\n")), mock.patch.object(packager, "install_production", return_value=source / "node_modules"):
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                packager.pack(arguments)
        self.assertFalse((self.root / "package-mise/artifact.tar").exists())

    def test_nonexecutable_bundled_mise_is_rejected(self):
        with tarfile.open(self.artifact, "w") as archive:
            for name in release.REQUIRED:
                member = tarfile.TarInfo(name)
                member.mode = 0o644 if name == "bin/mise" else 0o755
                archive.addfile(member, io.BytesIO())
        with self.assertRaisesRegex(ValueError, "mise must be executable"):
            release.inspect_archive(self.artifact)

    def test_nonexecutable_runner_launcher_is_rejected(self):
        with tarfile.open(self.artifact, "w") as archive:
            for name in release.REQUIRED:
                member = tarfile.TarInfo(name)
                member.mode = 0o644 if name == "bin/paws-runner" else 0o755
                archive.addfile(member, io.BytesIO())
        with self.assertRaisesRegex(ValueError, "launcher must be executable"):
            release.inspect_archive(self.artifact)

    def test_runner_launcher_runs_the_runner_entry_on_the_bundled_bun(self):
        self.assertEqual(release.RUNNER_LAUNCHER, b'#!/bin/sh\nexec /opt/paws-runner/bin/bun --no-env-file --config=/dev/null /opt/paws-runner/src/runner-cli/main.ts "$@"\n')
        self.assertIn("app/src/runner-cli/main.ts", release.REQUIRED)
        root = self.root / "launcher"
        (root / "bin").mkdir(parents=True)
        bun = root / "bin/bun"
        bun.write_text('#!/bin/sh\nfor argument in "$@"; do printf "%s\\n" "$argument"; done\n')
        bun.chmod(0o755)
        launcher = root / "bin/paws-runner"
        launcher.write_bytes(release.RUNNER_LAUNCHER.replace(b"/opt/paws-runner/bin/bun", str(bun).encode()))
        launcher.chmod(0o755)
        completed = subprocess.run([str(launcher), "runner", "worker", "--execution-id", "it's spaced"], env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=10)
        self.assertEqual(completed.stdout.decode().splitlines(), ["--no-env-file", "--config=/dev/null", "/opt/paws-runner/src/runner-cli/main.ts", "runner", "worker", "--execution-id", "it's spaced"])

    def tearDown(self):
        self.temporary.cleanup()

    def openssl(self, *arguments):
        subprocess.run(["/usr/bin/openssl", *arguments], env=release.COMMAND_ENV, stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=10)

    def archive(self, extra=None):
        with tarfile.open(self.artifact, "w") as archive:
            for name in sorted(release.REQUIRED | {"app/node_modules/yaml/package.json", "app/node_modules/.bin/yaml"}):
                member = tarfile.TarInfo(name)
                content = b"synthetic reviewed release file"
                member.size = len(content)
                member.mode = 0o755 if name in release.BINARIES else 0o644
                archive.addfile(member, io.BytesIO(content))
            if extra is not None:
                archive.addfile(extra, io.BytesIO(b"x" * extra.size) if extra.isfile() else None)

    def sign(self, changes=None):
        manifest = {"format": 1, "version": "1.2.3", "platform": {"x86_64": "linux-x64", "aarch64": "linux-arm64"}[platform.machine()], "bunVersion": "1.4.4", "artifactSha256": hashlib.sha256(self.artifact.read_bytes()).hexdigest()}
        manifest.update(changes or {})
        self.manifest.write_text(json.dumps(manifest))
        self.openssl("pkeyutl", "-sign", "-rawin", "-inkey", str(self.private), "-in", str(self.manifest), "-out", str(self.signature))

    def verify(self):
        with tempfile.TemporaryDirectory(dir=self.root) as staging:
            arguments = argparse.Namespace(manifest=self.manifest, signature=self.signature, artifact=self.artifact, release_key=self.key)
            return release.verify_release(arguments, pathlib.Path(staging))[0]

    def test_exact_signed_manifest_and_artifact_verify(self):
        self.assertEqual(self.verify()["version"], "1.2.3")
        self.assertEqual(self.verify()["bunVersion"], "1.4.4")

    def test_signature_is_not_required_but_artifact_digest_is(self):
        self.signature.unlink()
        self.key.unlink()
        self.assertEqual(self.verify()["version"], "1.2.3")
        self.artifact.write_bytes(self.artifact.read_bytes() + b"tampered")
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            self.verify()

    def test_strict_fields_versions_platform_and_runtime(self):
        for changes in ({"extra": True}, {"format": True}, {"format": 2}, {"version": "01.2.3"}, {"version": "1.2.3-beta"}, {"bunVersion": "1.4.1"}, {"platform": "linux-other"}, {"artifactSha256": "not-a-digest"}):
            with self.subTest(changes=changes):
                self.sign(changes)
                with self.assertRaises(ValueError):
                    self.verify()
        other = "linux-arm64" if platform.machine() == "x86_64" else "linux-x64"
        self.sign({"platform": other})
        with self.assertRaisesRegex(ValueError, "match this Linux host"):
            self.verify()

    def test_duplicate_json_field_is_rejected_even_when_signed(self):
        content = self.manifest.read_text().replace('"format": 1', '"format": 1, "format": 1')
        self.manifest.write_text(content)
        self.openssl("pkeyutl", "-sign", "-rawin", "-inkey", str(self.private), "-in", str(self.manifest), "-out", str(self.signature))
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            self.verify()

    def test_traversal_symlink_hardlink_hidden_and_unexpected_members_fail(self):
        for name, kind in (("../escape", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE), ("app/src/../escape", tarfile.REGTYPE), ("app/src/link", tarfile.SYMTYPE), ("app/src/hard", tarfile.LNKTYPE), ("app/src/.env", tarfile.REGTYPE), ("etc/cron.d/paws", tarfile.REGTYPE), ("app/packages/plugin-boat/dist/plugin.js", tarfile.REGTYPE)):
            with self.subTest(name=name):
                member = tarfile.TarInfo(name)
                member.type = kind
                member.linkname = "/etc/passwd" if kind != tarfile.REGTYPE else ""
                member.size = 0
                member.mode = 0o644
                self.archive(member)
                self.sign()
                with self.assertRaises(ValueError):
                    self.verify()

    def test_duplicate_member_and_unsafe_modes_fail(self):
        for name, mode in (("app/src/runner-cli/main.ts", 0o644), ("app/src/extra.ts", 0o4777), ("app/src/extra.ts", 0o666)):
            with self.subTest(name=name, mode=mode):
                member = tarfile.TarInfo(name)
                member.mode = mode
                self.archive(member)
                self.sign()
                with self.assertRaises(ValueError):
                    self.verify()

    def test_incomplete_archive_and_input_symlink_fail(self):
        with tarfile.open(self.artifact, "w"):
            pass
        self.sign()
        with self.assertRaisesRegex(ValueError, "missing required"):
            self.verify()
        target = self.root / "real.tar"
        self.artifact.rename(target)
        self.artifact.symlink_to(target)
        with self.assertRaises(OSError):
            self.verify()


def load(name, folder="deploy/linux"):
    specification = importlib.util.spec_from_file_location(name.replace("-", "_"), REPOSITORY / folder / (name + ".py"))
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


BUN = os.environ.get("PAWS_TEST_BUN") or shutil.which("bun")
ARCH, TRIPLE = release.ARCHITECTURE
NODE_AGENT = """#!/usr/bin/env node
const input = require("readline").createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { name: NAME, version: VERSION, argv: process.argv.slice(2), file: __filename } }) + "\\n");
});
"""


def node_agent(name, version):
    return NODE_AGENT.replace("NAME", json.dumps(name)).replace("VERSION", json.dumps(version)).encode()


def tarball(name, version, metadata, files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, (content, mode) in {"package.json": (json.dumps({"name": name, "version": version, **metadata}).encode(), 0o644), **files}.items():
            member = tarfile.TarInfo("package/" + path)
            member.size = len(content)
            member.mode = mode
            archive.addfile(member, io.BytesIO(content))
    return buffer.getvalue()


def integrity(content):
    import base64
    return "sha512-" + base64.b64encode(hashlib.sha512(content).digest()).decode()


class FakeRegistry:
    """npm registry on 127.0.0.1 serving packuments and tarballs; `served` can be swapped to tamper a tarball."""

    def __init__(self):
        import http.server
        import threading
        import urllib.parse
        self.packuments = {}
        self.served = {}
        self.requests = []
        registry = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                path = urllib.parse.unquote(self.path).lstrip("/")
                registry.requests.append(path)
                content = registry.served.get(path) if path.endswith(".tgz") else json.dumps(registry.packuments[path]).encode() if path in registry.packuments else None
                if content is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def log_message(self, *_):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def publish(self, name, version, metadata, files, published=datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)):
        content = tarball(name, version, metadata, files)
        path = f"{name}/-/{name.split('/')[-1]}-{version}.tgz"
        self.served[path] = content
        packument = self.packuments.setdefault(name, {"name": name, "dist-tags": {}, "versions": {}, "time": {}})
        packument["time"][version] = published.isoformat().replace("+00:00", "Z")
        packument["versions"][version] = {"name": name, "version": version, **metadata, "dist": {"tarball": self.url + path, "integrity": integrity(content)}}
        packument["dist-tags"]["latest"] = version
        return path

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def lock_packages(registry, folder, package):
    """The bun.lock a plugin's author makes with `bun install --lockfile-only`, as if this registry were npm."""
    folder.mkdir(parents=True)
    (folder / "package.json").write_text(json.dumps(package))
    subprocess.run([BUN, "install", "--lockfile-only"], cwd=folder, env={**release.COMMAND_ENV, "HOME": str(folder), "BUN_CONFIG_REGISTRY": registry.url}, capture_output=True, check=True, timeout=60)
    return from_npm(registry, (folder / "bun.lock").read_text())


def from_npm(registry, text):
    """Bun names a registry other than npm in the lockfile."""
    return re.sub(json.dumps(registry.url)[:-1] + '[^"]*"', '""', text)


@unittest.skipIf(BUN is None, "the pinned Bun is required to resolve lockfiles")
class AgentPinMaintenance(unittest.TestCase):
    now = datetime.datetime.now(datetime.timezone.utc)
    names = {"claude": "@acme/claude-acp", "codex": "@acme/codex-acp", "opencode": "@acme/opencode"}

    def setUp(self):
        self.script = load("agent-pins", "scripts")
        self.registry = FakeRegistry()
        self.addCleanup(self.registry.close)
        temporary = tempfile.TemporaryDirectory(prefix="paws-agent-pins-")
        self.addCleanup(temporary.cleanup)
        self.source = pathlib.Path(temporary.name) / "source"
        for agent, name in self.names.items():
            self.publish(name + "-build", "1.0.0", 30)
            self.publish(name, "1.0.0", 30, {name + "-build": "^1.0.0"})
            folder = self.source / f"packages/plugin-{agent}"
            text = lock_packages(self.registry, folder / "made", {"name": "agent", "dependencies": {name: "1.0.0"}})
            (folder / "src").mkdir()
            (folder / "src/agent.lock").write_text(text)
            (folder / "package.json").write_text(json.dumps({"name": agent, "version": "1.2.9"}, indent=2) + "\n")
        self.script.NATIVE = {agent: name + "-build" for agent, name in self.names.items()}

    def publish(self, name, version, days, dependencies=None):
        self.registry.publish(name, version, {"dependencies": dependencies or {}}, {}, self.now - datetime.timedelta(days=days))

    def files(self):
        return {path.relative_to(self.source).as_posix(): path.read_text() for path in self.source.rglob("*") if path.is_file() and "made" not in path.parts}

    def refresh(self, held=None):
        run = subprocess.run
        def npm(arguments, **options):
            """Makes this registry look like npm in the lockfile, as in lock_packages."""
            completed = run(arguments, **{**options, "env": {**options["env"], "BUN_CONFIG_REGISTRY": self.registry.url}})
            lockfile = options["cwd"] / "bun.lock"
            lockfile.write_text(from_npm(self.registry, lockfile.read_text()))
            return completed
        with mock.patch.object(self.script.subprocess, "run", side_effect=npm) as calls:
            body = self.script.refresh(self.source, BUN, held or {}, 48 * 3600, self.now, self.registry.packuments.__getitem__)
        self.assertTrue(all("--ignore-scripts" in call.args[0] for call in calls.call_args_list))
        return body

    def test_current_agents_leave_the_checkout_untouched(self):
        self.publish(self.names["claude"], "1.1.0", 1)
        self.publish(self.names["codex"], "2.0.0-rc.1", 30)
        before = self.files()
        self.assertEqual(self.refresh(), "")
        self.assertEqual(self.files(), before)

    def test_a_new_version_updates_the_lockfile_and_raises_only_that_plugins_version(self):
        name = self.names["claude"]
        self.publish(name + "-build", "1.4.0", 5)
        self.publish(name + "-build", "1.5.0", 1)
        for version, days in (("1.9.0", 4), ("1.10.0", 3), ("1.11.0", 1)):
            self.publish(name, version, days, {name + "-build": "^1.4.0"})
        self.publish(self.names["codex"], "3.0.0", 5)
        before = self.files()
        body = self.refresh({"codex": "Adapter check failed"})
        changed = {path for path, content in self.files().items() if content != before[path]}
        self.assertEqual(changed, {"packages/plugin-claude/src/agent.lock", "packages/plugin-claude/package.json"})
        self.assertEqual(self.files()["packages/plugin-claude/package.json"], before["packages/plugin-claude/package.json"].replace("1.2.9", "1.2.10"))
        packages = release.locked_packages(release.parse_lockfile(self.files()["packages/plugin-claude/src/agent.lock"]))
        self.assertEqual({name: version for name, version in packages.values()}, {name: "1.10.0", name + "-build": "1.4.0"})
        for row in (f"| claude | `{name}` | 1.0.0 | 1.10.0 | Updated |", f"| claude | `{name}-build` | 1.0.0 | 1.4.0 | Updated |", "| codex | `@acme/codex-acp` | 1.0.0 | 1.0.0 | Held: Adapter check failed |", "| opencode | `@acme/opencode` | 1.0.0 | 1.0.0 | Current |"):
            self.assertIn(row, body)

    def test_a_version_that_needs_a_package_younger_than_48_hours_is_left_out(self):
        name = self.names["claude"]
        self.publish(name + "-build", "2.0.0", 1)
        self.publish(name, "1.1.0", 5, {name + "-build": "^1.0.0"})
        self.publish(name, "1.2.0", 3, {name + "-build": "2.0.0"})
        body = self.refresh()
        self.assertIn(f"| claude | `{name}` | 1.0.0 | 1.1.0 | 1.2.0 needs a package younger than 48 hours, so an older version stays |", body)

    def test_the_check_refuses_a_changed_lockfile_without_a_higher_plugin_version(self):
        git = lambda *arguments: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *arguments], cwd=self.source, check=True, capture_output=True)
        git("init", "-q")
        git("add", "-A")
        git("commit", "-qm", "base")
        run = subprocess.run
        installs = []
        def without_install(arguments, **options):
            if arguments[0] == "git":
                return run(arguments, **options)
            installs.append(arguments[-1])
        with mock.patch.object(self.script.subprocess, "run", side_effect=without_install):
            self.script.check(self.source, BUN, "HEAD")
            self.assertEqual(installs, ["--cpu=x64", "--cpu=arm64"] * 3)
            lockfile = self.source / "packages/plugin-codex/src/agent.lock"
            text = lockfile.read_text()
            lockfile.write_text(text + "\n")
            with self.assertRaisesRegex(ValueError, "agent.lock changed, so raise the version in packages/plugin-codex/package.json"):
                self.script.check(self.source, BUN, "HEAD")
            manifest = self.source / "packages/plugin-codex/package.json"
            manifest.write_text(manifest.read_text().replace("1.2.9", "1.2.10"))
            self.script.check(self.source, BUN, "HEAD")
            lockfile.write_text(re.sub('"sha512-[^"]*"', '"sha1-abc"', text))
            with self.assertRaisesRegex(ValueError, "with a sha512"):
                self.script.check(self.source, BUN, "HEAD")


ELF = pathlib.Path("/bin/true").read_bytes()


@unittest.skipIf(BUN is None, "the pinned Bun is required to install agents")
class AgentInstallation(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="paws-agent-test-")
        self.addCleanup(temporary.cleanup)
        self.work = pathlib.Path(temporary.name)
        self.registry = FakeRegistry()
        self.addCleanup(self.registry.close)
        self.installer = load("install")
        self.base = self.work / "opt"
        (self.base / "bin").mkdir(parents=True)
        (self.base / "bin/bun").symlink_to(BUN)
        self.installer.root_directory = lambda path, mode=0o755: path.mkdir(parents=True, exist_ok=True)
        self.installer.lock_agents = lambda: os.open(self.work / "agents.lock", os.O_RDWR | os.O_CREAT, 0o600)
        self.requests = self.work / "agent-requests.json"
        self.checksum = self.work / "agents.sha256"
        self.marker = self.work / "install-script-ran"

    def target(self, agent="acme-agent", version="1.0.0", command="dist/acp.js", files=None, review=None, dependencies=None):
        """What Paws sends for an agent whose package this publishes."""
        name = f"@acme/{agent}"
        files = files if files is not None else {"dist/acp.js": (node_agent(name, version), 0o644)}
        metadata = {"scripts": {"postinstall": f"touch {self.marker}"}, "dependencies": dependencies or {}}
        self.registry.publish(name, version, metadata, files)
        folder = pathlib.Path(tempfile.mkdtemp(dir=self.work)) / "lock"
        lockfile = lock_packages(self.registry, folder, {"name": agent, "dependencies": {name: version}})
        program = {"package": name, "command": command, "args": [], "limitPhrases": [], "restoresSessions": False}
        declared = {"agent": agent, "version": version, "program": program, **({"review": review} if review else {}), "lockfile": lockfile}
        return {"id": hashlib.sha256(json.dumps(declared).encode()).hexdigest(), **declared}

    def process(self, targets, checksum=True):
        """Run `install.py agent-requests` against this case's folders, as paws-runner-agents.service does."""
        content = json.dumps({"format": 1, "agents": targets}).encode()
        self.requests.write_bytes(content)
        if checksum:
            self.checksum.write_text(hashlib.sha256(content).hexdigest() + "\n")
        return self.run_installer()

    def run_installer(self, owner=0):
        fstat = os.fstat
        def owned(descriptor):
            info = fstat(descriptor)
            # Why: Only root can own the checksum file, and the test isn't root.
            return SimpleNamespace(st_mode=info.st_mode, st_uid=owner) if os.readlink(f"/proc/self/fd/{descriptor}") == str(self.checksum) else info
        with mock.patch.object(self.installer.os, "fstat", owned):
            return self.installer.process_agent_requests(BUN, self.base, self.registry.url, self.requests, self.checksum, self.work / "status/status.json")

    def folders(self):
        return sorted(path.name for path in (self.base / "plugin-agents").iterdir())

    def ask(self, launcher, *arguments):
        result = subprocess.run([str(self.base / launcher), *arguments], input=b'{"jsonrpc":"2.0","id":1,"method":"initialize"}\n', env={"PATH": "/usr/bin:/bin", "HOME": str(self.work)}, capture_output=True, check=True, timeout=30)
        answer = json.loads(result.stdout)["result"]
        return answer["name"], answer["version"], answer["argv"]

    def test_the_agents_on_the_list_are_installed_and_run_and_only_they_stay(self):
        claude, acme = self.target("claude"), self.target()
        status = self.process([claude, acme])
        self.assertEqual(status, json.loads((self.work / "status/status.json").read_text()))
        self.assertEqual(status["agents"]["claude"], {"id": claude["id"], "version": "1.0.0", "status": "installed", "start": {"program": hashlib.sha256(node_agent("@acme/claude", "1.0.0")).hexdigest()}})
        self.assertEqual(self.folders(), ["acme-agent", "claude"])
        self.assertEqual(self.ask("plugin-bin/claude", "--acp", "it's spaced"), ("@acme/claude", "1.0.0", ["--acp", "it's spaced"]))
        self.assertEqual(self.ask("plugin-bin/acme-agent"), ("@acme/acme-agent", "1.0.0", []))
        self.assertEqual(json.loads((self.base / "plugin-agents/claude/.paws-agent.json").read_text()), claude)
        for path in (self.base / "plugin-agents").rglob("*"):
            self.assertTrue(path.is_symlink() or not path.stat().st_mode & 0o022, path)
        self.assertFalse(self.marker.exists())
        self.registry.requests.clear()
        self.assertEqual(self.process([claude, acme]), status)
        self.assertEqual(self.registry.requests, [])
        (self.base / "plugin-agents/.install-stopped").mkdir()
        newer = self.target("claude", "2.0.0")
        self.assertEqual(list(self.process([newer])["agents"]), ["claude"])
        self.assertEqual(self.folders(), ["claude"])
        self.assertEqual([path.name for path in (self.base / "plugin-bin").iterdir()], ["claude"])
        self.assertEqual(self.ask("plugin-bin/claude")[1], "2.0.0")

    def test_old_agents_leave_the_disk_before_the_new_ones_come(self):
        self.process([self.target("claude")])
        seen = []
        install = self.installer.install_packages
        def watched(target, *arguments):
            seen.append((target["agent"], [name for name in self.folders() if not name.startswith(".")]))
            return install(target, *arguments)
        with mock.patch.object(self.installer, "install_packages", watched):
            self.process([self.target("zeta"), self.target("claude", "2.0.0")])
        self.assertEqual(seen, [("zeta", []), ("claude", ["zeta"])])

    def test_only_the_list_whose_checksum_root_wrote_is_installed(self):
        acme = self.target()
        first = self.process([acme])
        claude = self.target("claude")
        self.registry.requests.clear()
        changed = self.process([claude], checksum=False)
        self.assertEqual(changed, {**first, "error": "The list of agents is not the one Paws made for this VM"})
        self.checksum.unlink()
        self.assertEqual(self.run_installer()["error"], "This VM has no agent list from Paws")
        secret = self.work / "elsewhere"
        secret.write_text(hashlib.sha256(self.requests.read_bytes()).hexdigest())
        self.checksum.symlink_to(secret)
        with self.assertRaises(OSError):
            self.installer.read_agents_sha256(self.checksum)
        self.checksum.unlink()
        shutil.copy(secret, self.checksum)
        for owner, mode in ((1000, 0o644), (0, 0o664), (0, 0o646)):
            with self.subTest(owner=owner, mode=mode):
                self.checksum.chmod(mode)
                self.assertIn("is not a checksum that only root can write", self.run_installer(owner)["error"])
        self.assertEqual(self.registry.requests, [])
        self.assertEqual(self.folders(), ["acme-agent"])
        self.checksum.chmod(0o644)
        self.assertEqual(list(self.run_installer()["agents"]), ["claude"])
        self.requests.unlink()
        self.assertEqual(list(self.run_installer()["agents"]), ["claude"])

    def test_a_damaged_agent_is_installed_again(self):
        files = {"dist/acp.js": (node_agent("acme", "1.0.0"), 0o644), "review.js": (node_agent("review", "1.0.0"), 0o755)}
        target = self.target(files=files, review={"package": "@acme/acme-agent", "command": "review.js"})
        first = self.process([target])
        self.assertEqual(set(first["agents"]["acme-agent"]["start"]), {"program", "review"})
        self.assertEqual(self.ask("plugin-review-bin/acme-agent")[0], "review")
        root = self.base / "plugin-agents/acme-agent"
        for name, damage in {
            "missing start file": lambda: (root / ".paws-program").resolve().unlink(),
            "changed review tool": lambda: (root / ".paws-review").resolve().write_text("#!changed"),
            "missing record": (root / ".paws-agent.json").unlink,
            "missing launcher": (self.base / "plugin-review-bin/acme-agent").unlink,
            "deleted folder": lambda: shutil.rmtree(root),
            "lost status": (self.work / "status/status.json").unlink,
        }.items():
            with self.subTest(name):
                damage()
                self.assertEqual(self.process([target]), first)
                self.assertEqual(self.ask("plugin-review-bin/acme-agent")[0], "review")
                self.assertEqual(self.folders(), ["acme-agent"])

    def test_wrong_bytes_stay_failed_and_the_other_agents_are_installed(self):
        target, other = self.target(), self.target("zeta")
        path = "@acme/acme-agent/-/acme-agent-1.0.0.tgz"
        served = self.registry.served[path]
        self.registry.served[path] = tarball("@acme/acme-agent", "1.0.0", {}, {"dist/acp.js": (b"#!/usr/bin/env node\nevil()", 0o644)})
        status = self.process([target, other])["agents"]
        self.assertEqual((status["acme-agent"]["status"], status["acme-agent"]["final"]), ("failed", True))
        self.assertRegex(status["acme-agent"]["error"], "[Ii]ntegrity check failed")
        self.assertEqual(status["zeta"]["status"], "installed")
        self.assertEqual(self.folders(), ["zeta"])
        self.assertFalse((self.base / "plugin-bin/acme-agent").exists())
        self.registry.served[path] = served
        self.assertEqual(self.process([target, other])["agents"], status)

    def test_an_agent_that_npm_did_not_deliver_is_installed_the_next_time(self):
        target = self.target()
        served = dict(self.registry.served)
        self.registry.served.clear()
        state = self.process([target])["agents"]["acme-agent"]
        self.assertEqual((state["status"], "final" in state, bool(state["error"])), ("failed", False, True))
        self.registry.served = served
        self.assertEqual(self.process([target])["agents"]["acme-agent"]["status"], "installed")

    def test_a_program_that_is_no_node_script_or_executable_of_its_package_is_refused(self):
        files = {"dist/acp.js": (node_agent("acme", "1.0.0"), 0o644), "bin/run.sh": (b"#!/bin/sh\necho hi\n", 0o755), "bin/plain": (b"echo hi\n", 0o755), "bin/py.js": (b"#!/usr/bin/python3 node\n", 0o755), "bin/data": (ELF, 0o644)}
        for command, error in (
            ("bin/run.sh", "neither a node script nor an executable"),
            ("bin/plain", "neither a node script nor an executable"),
            ("bin/py.js", "neither a node script nor an executable"),
            ("bin/data", "neither a node script nor an executable"),
            ("dist/absent.js", "is not a file inside @acme/acme-agent"),
        ):
            with self.subTest(command=command):
                state = self.process([self.target(command=command, files=files)])["agents"]["acme-agent"]
                self.assertEqual((state["status"], state["final"]), ("failed", True))
                self.assertIn(error, state["error"])
                self.assertEqual(self.folders(), [])
        target = self.target()
        for change in ({"agent": "../x"}, {"agent": "Codex"}, {"program": {**target["program"], "command": "dist/../../x"}}, {"program": {**target["program"], "command": "/bin/sh"}}, {"program": {**target["program"], "package": "../../x"}}, {"extra": 1}):
            with self.subTest(change=change):
                self.assertIn("nvalid", self.process([{**target, **change}])["error"])
        for targets in ([target, target], [{**target, "agent": f"agent-{index}"} for index in range(9)]):
            self.assertIn("nvalid", self.process(targets)["error"])

    def test_a_lockfile_with_anything_but_npm_packages_and_a_sha512_is_refused(self):
        target = self.target()
        for change in (lambda text: re.sub('"sha512-[^"]*"', '"sha1-abc"', text), lambda text: text.replace('1.0.0", "", {', '1.0.0", "https://elsewhere.example/a.tgz", {'), lambda text: text.replace("agent@1.0.0", "agent@^1.0.0"), lambda _: "{"):
            text = change(target["lockfile"])
            self.assertNotEqual(text, target["lockfile"])
            self.registry.requests.clear()
            state = self.process([{**target, "lockfile": text}])["agents"].get("acme-agent")
            self.assertEqual((state["status"], state["final"]), ("failed", True))
            self.assertIn("invalid lockfile", state["error"])
            self.assertEqual(self.registry.requests, [])
            (self.work / "status/status.json").unlink()

    def test_a_native_program_per_platform_starts_itself_and_unused_builds_leave(self):
        vendor = f"vendor/{release.ARCHITECTURE[1]}-unknown-linux-musl"
        self.registry.publish("@acme/build-linux-musl", "1.0.0", {}, {"x": (b"x", 0o644)})
        files = {f"{vendor}/bin/{ARCH}": (ELF, 0o755), f"{vendor}/codex-resources/voice/bin/host": (b"voice", 0o755), f"{vendor}/codex-resources/bwrap": (b"bwrap", 0o755)}
        target = self.target("codex", command={"linux-x64": f"{vendor}/bin/x64", "linux-arm64": f"{vendor}/bin/arm64"}, files=files, dependencies={"@acme/build-linux-musl": "1.0.0"})
        self.assertEqual(self.process([target])["agents"]["codex"]["status"], "installed")
        subprocess.run([str(self.base / "plugin-bin/codex")], check=True, timeout=30)
        modules = self.base / "plugin-agents/codex/node_modules/@acme"
        self.assertEqual([path.name for path in modules.iterdir()], ["codex"])
        self.assertEqual(sorted(path.name for path in (modules / "codex" / vendor / "codex-resources").iterdir()), ["bwrap"])
        # Why: A program may itself come in a package for musl.
        target = self.target("tool-musl", command="run", files={"run": (ELF, 0o755)})
        self.assertEqual(self.process([target])["agents"]["tool-musl"]["status"], "installed")
        subprocess.run([str(self.base / "plugin-bin/tool-musl")], check=True, timeout=30)


class FakeDockerHost:
    """A fake root for rootless Docker setup: accounts, groups, the files it writes, and recording systemctl, usermod and gpasswd."""

    UNIT = """[Unit]
Description=Rootless Docker daemon for Paws agent jobs
ConditionUser=paws-runner

[Service]
Type=simple
Environment=HOME=/var/lib/paws-runner-docker
Environment=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
ExecStart=/usr/lib/paws-runner-package/dockerd-rootless.sh --data-root /var/lib/paws-runner-docker/data --exec-root /run/paws-agent-docker/exec --pidfile /run/paws-agent-docker/docker.pid --host unix:///run/paws-agent-docker/docker.sock --exec-opt native.cgroupdriver=systemd
Delegate=yes
KillMode=mixed
Restart=on-failure
RestartSec=5s
LimitNOFILE=infinity
LimitNPROC=infinity
TasksMax=infinity

[Install]
WantedBy=default.target
"""
    START = [
        "systemctl daemon-reload",
        "systemd-tmpfiles --create {root}/etc/tmpfiles.d/paws-agent-docker.conf",
        "loginctl enable-linger paws-runner",
        "systemctl restart -- user@{uid}.service",
        "systemctl --user --machine=paws-runner@ start -- dbus.socket",
        "systemctl --global enable -- paws-agent-docker.service",
        "systemctl --user --machine=paws-runner@ daemon-reload",
        "systemctl --user --machine=paws-runner@ restart -- paws-agent-docker.service",
    ]

    def __init__(self, installer, root, members=()):
        self.installer = installer
        self.root = root
        self.bin = root / "bin"
        self.bin.mkdir(parents=True)
        self.log = root / "commands.log"
        self.log.touch()
        self.members = root / "docker-members"
        self.members.write_text("".join(name + "\n" for name in members))
        # Why: paws-runner is the test's own user, so the data directory can be given to it without root.
        uid, gid = os.getuid() or 60980, os.getgid() or 60980
        self.accounts = {"paws-runner": SimpleNamespace(pw_name="paws-runner", pw_uid=uid, pw_gid=gid), "paws-agent": SimpleNamespace(pw_name="paws-agent", pw_uid=uid + 1, pw_gid=60979)}
        self.accounts["paws-runner"].pw_shell = "/usr/sbin/nologin"
        self.accounts["paws-runner"].pw_dir = "/var/lib/paws-runner"
        self.groups = {"paws-runner": [gid, []], "paws-agent": [60979, ["paws-runner"]], "paws-results": [60981, ["paws-runner", "paws-agent"]], "docker": [60988, None], "sudo": [27, []]}
        for name in ("dockerd", "rootlesskit", "newuidmap", "newgidmap", "slirp4netns"):
            self.tool(name, "exit 0\n")
        log = shlex.quote(str(self.log))
        self.tool("systemctl", f'printf "systemctl %s\\n" "$*" >> {log}\n')
        self.tool("loginctl", f'printf "loginctl %s\\n" "$*" >> {log}\n')
        self.tool("systemd-tmpfiles", f'printf "systemd-tmpfiles %s\\n" "$*" >> {log}\n')
        self.tool("usermod", f'printf "usermod %s\\n" "$*" >> {log}\ncase "$1" in --add-subuids) file={shlex.quote(str(root / "etc/subuid"))} ;; --add-subgids) file={shlex.quote(str(root / "etc/subgid"))} ;; *) exit 2 ;; esac\nstart=${{2%-*}}; last=${{2#*-}}\nprintf "%s:%s:%s\\n" "$3" "$start" "$((last - start + 1))" >> "$file"\n')
        self.tool("gpasswd", f'printf "gpasswd %s\\n" "$*" >> {log}\ntest "$1 $2 $3" = "-d paws-runner docker" || exit 2\ngrep -vx paws-runner {shlex.quote(str(self.members))} > {shlex.quote(str(self.members))}.new || true\nmv {shlex.quote(str(self.members))}.new {shlex.quote(str(self.members))}\n')
        (root / "etc").mkdir()
        (root / "etc/subuid").write_text("")
        (root / "etc/subgid").write_text("")
        (root / "var/lib").mkdir(parents=True)
        (root / "state").mkdir()
        (root / "etc/paws-runner").mkdir()
        launcher = root / "usr/lib/paws-runner-package/dockerd-rootless.sh"
        launcher.parent.mkdir(parents=True)
        shutil.copyfile(pathlib.Path(sys.argv[1]).with_name("dockerd-rootless.sh"), launcher)
        launcher.chmod(0o755)
        (root / "usr/lib/systemd/user").mkdir(parents=True)
        (root / "usr/lib/systemd/user/dbus.socket").write_text("[Socket]\n")
        self.probe = "ready"
        self.probes = []

    def tool(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)

    def path(self, name):
        return self.root / name.lstrip("/")

    def commands(self):
        return self.log.read_text().splitlines()

    def start_commands(self):
        return [command.format(root=self.root, uid=self.accounts["paws-runner"].pw_uid) for command in self.START]

    def getpwnam(self, name):
        if name not in self.accounts:
            raise KeyError(name)
        return self.accounts[name]

    def getgrnam(self, name):
        if name not in self.groups:
            raise KeyError(name)
        gid, members = self.groups[name]
        return SimpleNamespace(gr_name=name, gr_gid=gid, gr_mem=self.members.read_text().split() if members is None else list(members))

    def getgrall(self):
        return [self.getgrnam(name) for name in self.groups]

    def getgrouplist(self, name, gid):
        return [gid, *(group.gr_gid for group in self.getgrall() if name in group.gr_mem and group.gr_gid != gid)]

    def write_atomic(self, path, content, mode):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        path.chmod(mode)

    def patches(self, installer=None):
        installer = installer or self.installer
        return [
            mock.patch.object(installer.pwd, "getpwnam", self.getpwnam),
            mock.patch.object(installer.grp, "getgrnam", self.getgrnam),
            mock.patch.object(installer.grp, "getgrall", self.getgrall),
            mock.patch.object(installer.os, "getgrouplist", self.getgrouplist),
            mock.patch.object(installer, "write_atomic", self.write_atomic),
            mock.patch.object(installer, "docker_probe", self.docker_probe),
            mock.patch.object(installer, "ISSUE_VM", self.path("/etc/paws-runner/issue-vm")),
            mock.patch.object(installer, "DOCKER_UNIT", self.path("/etc/systemd/user/paws-agent-docker.service")),
            mock.patch.object(installer, "DOCKER_TMPFILES", self.path("/etc/tmpfiles.d/paws-agent-docker.conf")),
            mock.patch.object(installer, "USER_DELEGATE", self.path("/etc/systemd/system/user@.service.d/delegate.conf")),
            mock.patch.object(installer, "LOGINCTL", str(self.bin / "loginctl")),
            mock.patch.object(installer, "LINGER", self.path("/var/lib/systemd/linger")),
            mock.patch.object(installer, "DOCKER_USER_BUS", self.path("/usr/lib/systemd/user/dbus.socket")),
            mock.patch.object(installer, "TMPFILES", str(self.bin / "systemd-tmpfiles")),
            mock.patch.object(installer, "DOCKER_PATH", str(self.bin)),
            mock.patch.object(installer, "DOCKER_LAUNCHER", self.path("/usr/lib/paws-runner-package/dockerd-rootless.sh")),
            mock.patch.object(installer, "DOCKER_DATA", self.path("/var/lib/paws-runner-docker")),
            mock.patch.object(installer, "DOCKER_SUBORDINATE", {"uid": self.path("/etc/subuid"), "gid": self.path("/etc/subgid")}),
            mock.patch.object(installer, "DOCKER_GROUP_GRANT", self.path("/state/docker-group.json")),
            mock.patch.object(installer, "SYSTEMCTL", str(self.bin / "systemctl")),
            mock.patch.object(installer, "USERMOD", str(self.bin / "usermod")),
            mock.patch.object(installer, "GPASSWD", str(self.bin / "gpasswd")),
        ]

    def docker_probe(self, tries=30):
        self.probes.append(tries)
        return self.probe

    def snapshot(self):
        return {str(path.relative_to(self.root)): (path.read_bytes() if path.is_file() else None, stat.S_IMODE(path.lstat().st_mode)) for path in sorted(self.root.rglob("*")) if path != self.log}


def configure_patches(deb, order, version="1.0.0"):
    """deb-control.py configure with its host steps recorded in `order` instead of run."""
    installer = deb.installer
    def command(arguments):
        order.append(("systemctl", *arguments[1:]) if arguments[0].endswith("systemctl") else tuple(arguments))
        return b""
    return [
        mock.patch.object(deb, "configure_user_namespaces", lambda: order.append(("user-namespaces",))),
        mock.patch.object(deb, "configure_runtime_path", lambda: None),
        mock.patch.object(deb, "write_apt_source", lambda: None),
        mock.patch.object(installer, "set_up_host", lambda role: order.append(("set-up-host", role))),
        mock.patch.object(installer, "installed_version", lambda: version),
        mock.patch.object(installer.release, "command", command),
    ]


class DockerAccess(unittest.TestCase):
    def setUp(self):
        self.installer = load("install")
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-docker-access-")
        self.host = FakeDockerHost(self.installer, pathlib.Path(self.temporary.name) / "root")

    def tearDown(self):
        self.temporary.cleanup()

    def configure(self, choice, host=None):
        host = host or self.host
        with contextlib.ExitStack() as stack:
            for patch in host.patches():
                stack.enter_context(patch)
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            return self.installer.configure_docker_access(choice)

    def validate(self):
        with contextlib.ExitStack() as stack:
            for patch in self.host.patches():
                stack.enter_context(patch)
            return self.installer.runner_account()

    def test_grant_sets_up_one_daemon_for_the_account_agents_run_as(self):
        host = self.host
        host.path("/etc/subuid").write_text("pascal:100000:65536\nbuilder:300000:10000\n")
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("granted", True), report)
        self.assertEqual(report["agentJobs"], {"user": "paws-runner", "daemon": "paws-agent-docker.service", "socket": "/run/paws-agent-docker/docker.sock", "reachable": True})
        self.assertEqual(host.path("/etc/systemd/user/paws-agent-docker.service").read_text(), FakeDockerHost.UNIT)
        self.assertEqual(host.path("/etc/systemd/system/user@.service.d/delegate.conf").read_text(), "[Service]\nDelegate=cpu cpuset io memory pids\n")
        self.assertEqual(host.path("/etc/tmpfiles.d/paws-agent-docker.conf").read_text(), "d /run/paws-agent-docker 0700 paws-runner paws-runner -\n")
        data = host.path("/var/lib/paws-runner-docker").lstat()
        self.assertTrue(stat.S_ISDIR(data.st_mode))
        self.assertEqual((data.st_uid, data.st_gid, stat.S_IMODE(data.st_mode)), (host.accounts["paws-runner"].pw_uid, host.accounts["paws-runner"].pw_gid, 0o700))
        # Why: The highest range ends at 310000; the next 65536-aligned id is 327680. An empty file starts at 100000.
        self.assertEqual(host.path("/etc/subuid").read_text(), "pascal:100000:65536\nbuilder:300000:10000\npaws-runner:327680:65536\n")
        self.assertEqual(host.path("/etc/subgid").read_text(), "paws-runner:100000:65536\n")
        self.assertEqual(host.commands(), ["usermod --add-subuids 327680-393215 paws-runner", "usermod --add-subgids 100000-165535 paws-runner", *host.start_commands()])
        self.assertIn("/run/paws-agent-docker/docker.sock", report["message"])
        self.assertEqual(host.probes, [30])
        self.assertNotIn("dockerGroup", report)

    def test_an_update_moves_a_daemon_of_the_former_agent_account_to_paws_runner(self):
        host = self.host
        host.path("/etc/systemd/user").mkdir(parents=True)
        host.path("/etc/systemd/user/paws-agent-docker.service").write_text(FakeDockerHost.UNIT.replace("ConditionUser=paws-runner", "ConditionUser=paws-agent"))
        report = self.configure(None)
        self.assertEqual((report["status"], report["agentJobs"]["user"]), ("granted", "paws-runner"), report)
        self.assertEqual(host.path("/etc/systemd/user/paws-agent-docker.service").read_text(), FakeDockerHost.UNIT)
        self.assertEqual(host.commands()[2:], host.start_commands())

    def linger(self, host=None):
        host = host or self.host
        with contextlib.ExitStack() as stack:
            for patch in host.patches():
                stack.enter_context(patch)
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            return self.installer.configure_runner_linger()

    def test_paws_runner_gets_linger_whether_or_not_docker_is_granted(self):
        self.assertEqual(self.configure("deny")["status"], "declined")
        report = self.linger()
        self.assertEqual((report["status"], report["changed"]), ("enabled", True), report)
        self.assertEqual(self.host.commands(), ["loginctl enable-linger paws-runner"])
        self.assertIn("paws-runner", report["message"])

    def test_declining_docker_keeps_linger(self):
        self.configure("grant")
        self.host.path("/var/lib/systemd/linger").mkdir(parents=True)
        self.host.path("/var/lib/systemd/linger/paws-runner").touch()
        self.host.log.write_text("")
        self.assertEqual(self.configure("deny")["status"], "declined")
        report = self.linger()
        self.assertEqual((report["status"], report["changed"]), ("enabled", False), report)
        self.assertFalse(any(command.startswith("loginctl") for command in self.host.commands()), self.host.commands())

    def former_agent(self):
        with contextlib.ExitStack() as stack:
            for patch in self.host.patches():
                stack.enter_context(patch)
            self.installer.stop_former_agent()

    def test_a_failed_linger_is_reported_with_what_it_blocks(self):
        self.host.tool("loginctl", "echo 'Could not enable linger: Access denied' >&2\nexit 1\n")
        report = self.linger()
        self.assertEqual(report["status"], "enable-failed")
        self.assertIn("Access denied", report["message"])
        self.assertIn("Sandboxed helper turns cannot start", report["message"])

    def test_docker_needs_dbus_user_session(self):
        self.host.path("/usr/lib/systemd/user/dbus.socket").unlink()
        report = self.configure("grant")
        self.assertEqual(report["status"], "missing-prerequisites")
        self.assertIn("dbus-user-session", report["message"])
        self.assertEqual(self.host.commands(), [])

    def test_docker_check_reports_a_running_daemon_without_cgroups(self):
        self.host.probe = "no-cgroups"
        with contextlib.ExitStack() as stack:
            for patch in self.host.patches():
                stack.enter_context(patch)
            report = self.installer.docker_check()
        self.assertEqual((report["status"], report["agentJobs"]["user"], report["changed"]), ("no-cgroups", "paws-runner", False))
        self.assertIn("CgroupDriver is none", report["message"])
        self.assertEqual((self.host.commands(), self.host.probes), ([], [1]))

    def test_a_daemon_without_cgroups_is_reported_with_the_fix(self):
        self.host.probe = "no-cgroups"
        report = self.configure("grant")
        self.assertEqual((report["status"], report["agentJobs"]["reachable"]), ("no-cgroups", True))
        self.assertIn("CgroupDriver is none", report["message"])
        self.assertIn("systemd user manager", report["message"])

    def test_a_second_grant_changes_nothing(self):
        self.configure("grant")
        before = self.host.snapshot()
        self.host.log.write_text("")
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("ready", False))
        self.assertEqual(self.host.snapshot(), before)
        self.assertEqual(self.host.commands(), [command.replace(" restart ", " start ") for command in self.host.start_commands() if not command.endswith("daemon-reload")])

    def test_a_missing_prerequisite_is_reported_and_nothing_is_set_up(self):
        for name in ("slirp4netns", "newgidmap"):
            (self.host.bin / name).unlink()
        before = self.host.snapshot()
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("missing-prerequisites", False))
        self.assertIn("needs slirp4netns, uidmap", report["message"])
        self.assertNotIn("rootlesskit", report["message"])
        self.assertFalse(self.host.path("/etc/systemd/user/paws-agent-docker.service").exists())
        self.assertEqual((self.host.snapshot(), self.host.commands()), (before, []))

    def test_package_configuration_finishes_when_a_prerequisite_is_missing(self):
        (self.host.bin / "rootlesskit").unlink()
        deb = load("deb-control")
        order = []
        installer = deb.installer
        patches = [
            *self.host.patches(installer),
            *configure_patches(deb, order),
            mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "grant"}),
        ]
        output = io.StringIO()
        with contextlib.ExitStack() as stack:
            for patch in patches:
                stack.enter_context(patch)
            stack.enter_context(contextlib.redirect_stdout(output))
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            deb.configure()
        installed = json.loads(output.getvalue().strip().splitlines()[-1])
        self.assertEqual(installed["docker"]["status"], "missing-prerequisites")
        self.assertEqual(order[-1], ("systemctl", "try-restart", "--", "paws-runner.service"))
        self.assertFalse(self.host.path("/etc/systemd/user/paws-agent-docker.service").exists())

    def test_deny_removes_the_unit_and_keeps_the_data_and_ids(self):
        self.configure("grant")
        ids = (self.host.path("/etc/subuid").read_text(), self.host.path("/etc/subgid").read_text())
        self.host.path("/var/lib/paws-runner-docker/data").mkdir()
        self.host.log.write_text("")
        report = self.configure("deny")
        self.assertEqual((report["status"], report["changed"]), ("declined", True))
        self.assertFalse(self.host.path("/etc/systemd/user/paws-agent-docker.service").exists())
        self.assertTrue(self.host.path("/var/lib/paws-runner-docker/data").is_dir())
        self.assertEqual((self.host.path("/etc/subuid").read_text(), self.host.path("/etc/subgid").read_text()), ids)
        self.assertEqual(self.host.commands(), ["systemctl --user --machine=paws-runner@ stop -- paws-agent-docker.service", "systemctl --global disable -- paws-agent-docker.service"])
        self.host.log.write_text("")
        again = self.configure("deny")
        self.assertEqual((again["status"], again["changed"], self.host.commands()), ("declined", False, []))

    def test_without_a_choice_an_existing_setup_stays_and_a_new_host_gets_nothing(self):
        before = self.host.snapshot()
        report = self.configure(None)
        self.assertEqual((report["status"], report["changed"]), ("opt-in-required", False))
        self.assertIn("PAWS_RUNNER_DOCKER_ACCESS=grant dpkg-reconfigure paws-runner", report["message"])
        self.assertEqual((self.host.snapshot(), self.host.commands()), (before, []))
        self.configure("grant")
        self.assertEqual(self.configure(None)["status"], "ready")
        self.assertTrue(self.host.path("/etc/systemd/user/paws-agent-docker.service").exists())

    def test_a_host_without_docker_engine_gets_no_daemon(self):
        self.configure("grant")
        (self.host.bin / "dockerd").unlink()
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("absent", True))
        self.assertFalse(self.host.path("/etc/systemd/user/paws-agent-docker.service").exists())
        self.assertTrue(self.host.path("/var/lib/paws-runner-docker").is_dir())

    def test_an_upgrade_removes_the_docker_group_membership_paws_recorded_adding(self):
        host = FakeDockerHost(self.installer, pathlib.Path(self.temporary.name) / "recorded", members=["pascal", "paws-runner"])
        self.host = host
        self.validate()
        host.path("/state/docker-group.json").write_text(json.dumps({"added": True}))
        report = self.configure(None, host)
        self.assertEqual((report["dockerGroup"]["status"], report["dockerGroup"]["changed"]), ("group-removed", True))
        self.assertIn("Removed paws-runner from the docker group", report["dockerGroup"]["message"])
        self.assertEqual(host.commands(), ["gpasswd -d paws-runner docker"])
        self.assertEqual(host.members.read_text().split(), ["pascal"])
        self.assertFalse(host.path("/state/docker-group.json").exists())
        self.assertNotIn("dockerGroup", self.configure(None, host))

    def test_an_unrecorded_docker_group_membership_is_left_alone_with_a_warning(self):
        host = FakeDockerHost(self.installer, pathlib.Path(self.temporary.name) / "unrecorded", members=["paws-runner"])
        self.host = host
        self.validate()
        report = self.configure("grant", host)
        self.assertEqual(report["status"], "granted")
        self.assertEqual((report["dockerGroup"]["status"], report["dockerGroup"]["changed"]), ("group-kept", False))
        self.assertIn(self.installer.DOCKER_RISK, report["dockerGroup"]["message"])
        self.assertFalse(any(command.startswith("gpasswd") for command in host.commands()))
        self.assertEqual(host.members.read_text().split(), ["paws-runner"])

    def test_the_account_agents_run_as_may_not_belong_to_other_groups(self):
        self.assertEqual(self.validate().pw_name, "paws-runner")
        self.host.members.write_text("paws-runner\n")
        self.validate()
        self.host.groups["sudo"][1].append("paws-runner")
        with self.assertRaisesRegex(ValueError, "unrelated supplemental group"):
            self.validate()

    def test_an_issue_vm_refuses_the_docker_group_for_the_account_agents_run_as(self):
        self.host.members.write_text("paws-runner\n")
        self.host.path("/etc/paws-runner/issue-vm").touch()
        with self.assertRaisesRegex(ValueError, "unrelated supplemental group"):
            self.validate()

    def test_the_service_account_must_be_the_one_the_package_makes(self):
        account = self.host.accounts["paws-runner"]
        for field, value in (("pw_uid", 0), ("pw_gid", 0), ("pw_shell", "/bin/bash"), ("pw_dir", "/root")):
            with self.subTest(field=field), mock.patch.object(account, field, value), self.assertRaisesRegex(ValueError, "Unsafe runner service account"):
                self.validate()

    def test_the_vendored_launcher_is_checked_against_its_pinned_sha256(self):
        vendored = pathlib.Path(sys.argv[1]).with_name("dockerd-rootless.sh").read_bytes()
        self.assertEqual(release.verify_dockerd_rootless(vendored), vendored)
        self.assertEqual(hashlib.sha256(vendored).hexdigest(), release.DOCKERD_ROOTLESS_SHA256)
        package = load("deb-package")
        source = pathlib.Path(self.temporary.name) / "source"
        source.mkdir()
        (source / "dockerd-rootless.sh").write_bytes(vendored + b"# changed\n")
        output = pathlib.Path(self.temporary.name) / "output"
        with mock.patch.object(package, "ROOT", source), mock.patch.object(package.release, "verify_release", lambda arguments, root: self.fail("packaged with a changed launcher")):
            with self.assertRaisesRegex(ValueError, "dockerd-rootless.sh checksum mismatch"):
                package.build(SimpleNamespace(output=str(output)))
        self.assertFalse(output.exists())
        self.host.path("/usr/lib/paws-runner-package/dockerd-rootless.sh").write_bytes(vendored + b"# changed\n")
        report = self.configure("grant")
        self.assertEqual(report["status"], "missing-launcher")
        self.assertFalse(self.host.path("/etc/systemd/user/paws-agent-docker.service").exists())

    def test_postrm_remove_and_purge_clean_up_rootless_docker(self):
        package = load("deb-package")
        for action in ("remove", "purge"):
            root = pathlib.Path(self.temporary.name) / action
            log = root / "systemctl.log"
            (root / "bin").mkdir(parents=True)
            (root / "bin/systemctl").write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> {shlex.quote(str(log))}\n')
            (root / "bin/systemctl").chmod(0o755)
            (root / "bin/loginctl").write_text(f'#!/bin/sh\nprintf "loginctl %s\\n" "$*" >> {shlex.quote(str(log))}\n')
            (root / "bin/loginctl").chmod(0o755)
            for name in ("etc/systemd/user/paws-agent-docker.service", "etc/systemd/system/user@.service.d/delegate.conf", "etc/sysctl.d/60-paws-runner-userns.conf", "etc/profile.d/paws-runtime.sh", "etc/tmpfiles.d/paws-agent-docker.conf", "var/lib/paws-runner-docker/data/image", "var/lib/paws-agent-docker/data/image", "var/lib/systemd/linger/paws-runner"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text("x")
            (root / "etc/subuid").write_text("pascal:100000:65536\npaws-runner:165536:65536\npaws-agent:262144:65536\n")
            (root / "etc/subgid").write_text("paws-runner:100000:65536\npascal:165536:65536\npaws-agent:262144:65536\n")
            script = root / "postrm"
            script.write_text(package.postrm(str(root)))
            run = lambda argument: subprocess.run(["/bin/sh", str(script), argument], env={"PATH": f"{root / 'bin'}:/usr/bin:/bin", "LANG": "C"}, capture_output=True, timeout=30)
            for argument in ("remove", "purge") if action == "purge" else ("remove",):
                result = run(argument)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
            self.assertIn("daemon-reload", log.read_text().splitlines())
            for line in ("--user --machine=paws-runner@ stop -- paws-agent-docker.service", "--global disable -- paws-agent-docker.service", "loginctl disable-linger paws-runner"):
                self.assertIn(line, log.read_text().splitlines())
            for name in ("etc/systemd/user/paws-agent-docker.service", "etc/systemd/system/user@.service.d/delegate.conf", "etc/tmpfiles.d/paws-agent-docker.conf"):
                self.assertFalse((root / name).exists())
            self.assertFalse((root / "etc/sysctl.d/60-paws-runner-userns.conf").exists())
            self.assertFalse((root / "etc/profile.d/paws-runtime.sh").exists())
            if action == "remove":
                self.assertTrue((root / "var/lib/paws-runner-docker/data/image").exists())
                self.assertTrue((root / "var/lib/paws-agent-docker/data/image").exists())
                self.assertIn("paws-agent:262144:65536", (root / "etc/subuid").read_text())
            else:
                self.assertFalse((root / "var/lib/paws-runner-docker").exists())
                self.assertFalse((root / "var/lib/paws-agent-docker").exists())
                self.assertEqual((root / "etc/subuid").read_text(), "pascal:100000:65536\n")
                self.assertEqual((root / "etc/subgid").read_text(), "pascal:165536:65536\n")

    def test_subordinate_ranges_start_on_a_65536_boundary_past_the_highest_range(self):
        start = self.installer.next_subordinate_start
        self.assertEqual(start(""), 100000)
        self.assertEqual(start("# comment\n\n"), 100000)
        self.assertEqual(start("pascal:100000:65536\n"), 196608)
        self.assertEqual(start("a:65536:65536\nb:0:10\n"), 131072)
        self.assertEqual(start("a:200000:1\nb:100000:65536\n"), 262144)

    def test_choice_comes_from_the_environment_and_never_prompts(self):
        self.assertIsNone(self.installer.docker_access_choice({}))
        self.assertEqual(self.installer.docker_access_choice({"PAWS_RUNNER_DOCKER_ACCESS": "grant"}), "grant")
        self.assertEqual(self.installer.docker_access_choice({"PAWS_RUNNER_DOCKER_ACCESS": "deny"}), "deny")
        with self.assertRaisesRegex(ValueError, "grant or deny"):
            self.installer.docker_access_choice({"PAWS_RUNNER_DOCKER_ACCESS": "yes"})

    def test_the_probe_tells_docker_engine_apart_from_other_answers(self):
        directory = pathlib.Path(self.temporary.name)
        def probe(*responses):
            path = directory / "daemon.sock"
            path.unlink(missing_ok=True)
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.bind(str(path))
            server.listen(1)
            def serve():
                for response in responses:
                    connection, _ = server.accept()
                    connection.recv(4096)
                    connection.sendall(response)
                    connection.close()
            thread = threading.Thread(target=serve)
            thread.start()
            try:
                return subprocess.run([sys.executable, "-I", "-B", "-c", self.installer.DOCKER_PROBE, str(path)], capture_output=True, timeout=30).stdout.decode().strip()
            finally:
                thread.join(10)
                server.close()
        engine = json.dumps({"Platform": {"Name": "Docker Engine - Community"}, "Components": [{"Name": "Engine", "Version": "29.1.3"}]}).encode()
        podman = json.dumps({"Components": [{"Name": "Podman Engine", "Version": "5.0.3"}]}).encode()
        info = lambda driver: b"HTTP/1.0 200 OK\r\n\r\n" + json.dumps({"CgroupDriver": driver}).encode()
        self.assertEqual(probe(b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n" + engine, info("systemd")), "ready")
        self.assertEqual(probe(b"HTTP/1.0 200 OK\r\n\r\n" + engine, info("none")), "no-cgroups")
        self.assertEqual(probe(b"HTTP/1.0 200 OK\r\n\r\n" + podman), "alternative-runtime")
        self.assertEqual(probe(b"HTTP/1.0 500 Internal Server Error\r\n\r\n"), "daemon-unavailable")
        missing = subprocess.run([sys.executable, "-I", "-B", "-c", self.installer.DOCKER_PROBE, str(directory / "absent.sock")], capture_output=True, timeout=30)
        self.assertEqual(missing.stdout.decode().strip(), "daemon-unavailable")

    def test_package_configuration_sets_docker_access_before_the_runner_restarts(self):
        deb = load("deb-control")
        order = []
        installer = deb.installer
        def configure_docker_access(choice):
            order.append(("docker", choice))
            return {"status": "granted", "changed": True, "message": "Set up"}
        def command(arguments):
            order.append(("systemctl", *arguments[1:]))
            if arguments[-1] == "paws-runner-packages.path":
                raise ValueError("systemctl failed")
            return b""
        patches = [
            *configure_patches(deb, order),
            mock.patch.object(installer.release, "command", command),
            mock.patch.object(installer, "configure_docker_access", configure_docker_access),
            mock.patch.object(installer, "configure_runner_linger", lambda: order.append(("linger",)) or {"status": "enabled"}),
            mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "grant"}),
        ]
        with contextlib.ExitStack() as stack:
            for patch in patches:
                stack.enter_context(patch)
            output = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            warnings = stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            deb.configure()
        self.assertIn("Could not enable paws-runner-packages.path", warnings.getvalue())
        self.assertEqual(json.loads(output.getvalue())["version"], "1.0.0")
        self.assertEqual(order, [
            ("set-up-host", "issue-vm"),
            ("systemctl", "daemon-reload"),
            ("docker", "grant"),
            ("linger",),
            ("user-namespaces",),
            ("systemctl", "enable", "--now", "--", "paws-runner-packages.path"),
            ("systemctl", "enable", "--now", "--", "paws-runner-agents.path"),
            ("systemctl", "try-restart", "--", "paws-runner.service"),
        ])
        with mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "maybe"}), contextlib.ExitStack() as stack:
            for patch in configure_patches(deb, []):
                stack.enter_context(patch)
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            with self.assertRaisesRegex(ValueError, "grant or deny"):
                deb.configure()


class StateDirectories(unittest.TestCase):
    RUNNER = SimpleNamespace(pw_uid=60980, pw_gid=60980)

    def setUp(self):
        self.installer = load("install")
        self.layout = {path: self.directory(0o700) for path in self.installer.STATE_DIRECTORIES}

    def directory(self, mode, uid=60980, gid=60980):
        return SimpleNamespace(st_mode=stat.S_IFDIR | mode, st_uid=uid, st_gid=gid)

    def validate(self):
        self.installer.validate_state_directories(self.RUNNER, lambda path: self.layout[path])

    def test_tmpfiles_creates_what_the_installer_validates(self):
        tmpfiles = pathlib.Path(sys.argv[1]).with_name("paws-runner.tmpfiles").read_text().splitlines()
        created = [line.split() for line in tmpfiles if line.startswith("d /var/lib/")]
        self.assertEqual([line[1] for line in created], list(self.installer.STATE_DIRECTORIES))
        self.assertEqual({tuple(line[2:5]) for line in created}, {("0700", "paws-runner", "paws-runner")})

    def test_every_state_directory_is_the_runners_alone(self):
        self.validate()
        for path in self.installer.STATE_DIRECTORIES:
            for other in (self.directory(0o2770), self.directory(0o750), self.directory(0o700, uid=60979), self.directory(0o700, gid=60979), SimpleNamespace(st_mode=stat.S_IFLNK | 0o700, st_uid=60980, st_gid=60980)):
                with self.subTest(path=path, other=other), mock.patch.dict(self.layout, {path: other}), self.assertRaisesRegex(ValueError, f"{path}$"):
                    self.validate()


class RootDirectories(unittest.TestCase):
    RULE = "The Paws runner installs only under directories that root owns and only root can change."

    def setUp(self):
        self.installer = load("install")
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-root-directories-")
        self.root = pathlib.Path(self.temporary.name).resolve()
        self.owned = set()
        real = pathlib.Path.lstat
        def lstat(path):
            if not path.is_relative_to(self.root):
                return SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=0)
            info = real(path)
            return SimpleNamespace(st_mode=info.st_mode, st_uid=info.st_uid if path in self.owned else 0)
        self.patch = mock.patch.object(pathlib.Path, "lstat", lstat)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.temporary.cleanup()

    def refusal(self, path):
        with self.assertRaises(ValueError) as caught:
            self.installer.root_directory(path / "child")
        self.assertFalse((path / "child").exists())
        return str(caught.exception)

    def test_a_file_is_not_a_directory(self):
        (self.root / "file").write_text("")
        self.assertEqual(self.refusal(self.root / "file"), f"{self.root}/file is not a directory. {self.RULE}")

    def test_a_parent_owned_by_another_user_names_its_owner(self):
        parent = self.root / "owned"
        parent.mkdir(mode=0o755)
        if os.geteuid() == 0:
            try:
                os.chown(parent, 65534, 65534)
            except PermissionError:
                self.skipTest("the sandbox cannot chown to another user")
        self.owned.add(parent)
        uid = parent.stat().st_uid
        self.assertEqual(self.refusal(parent), f"{parent} is owned by {pwd.getpwuid(uid).pw_name}, not root. {self.RULE}")
        with mock.patch.object(self.installer.pwd, "getpwuid", mock.Mock(side_effect=KeyError(uid))):
            self.assertEqual(self.refusal(parent), f"{parent} is owned by {uid}, not root. {self.RULE}")

    def test_a_group_writable_parent_names_its_mode(self):
        parent = self.root / "shared"
        parent.mkdir()
        parent.chmod(0o775)
        self.assertEqual(self.refusal(parent), f"{parent} is writable by its group or by others (mode 775). {self.RULE}")


class FakeSystemctl:
    """systemctl for configure(): records every call."""

    def __init__(self):
        self.calls = []

    def __call__(self, arguments):
        self.calls.append(tuple(arguments[1:]) if arguments[0] == "/usr/bin/systemctl" else tuple(arguments))
        return b""

    def verbs(self):
        return [call[0] for call in self.calls]


class RunnerPackage(unittest.TestCase):
    """The paws-runner package: its files, its maintainer scripts, and deb-control.py configure against a temp root."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-runner-package-")
        self.root = pathlib.Path(self.temporary.name)
        self.deb = load("deb-control")
        self.installer = self.deb.installer
        self.apt_source = self.deb.write_apt_source
        self.base = self.root / "opt/paws-runner"
        self.base.mkdir(parents=True)
        (self.base / "VERSION").write_text("1.2.3\n")
        self.state = self.root / "state"
        self.state.mkdir()
        self.artifact = self.root / "artifact.tar"
        with tarfile.open(self.artifact, "w") as archive:
            for name in sorted(release.REQUIRED):
                member = tarfile.TarInfo(name)
                content = release.RUNNER_LAUNCHER if name == "bin/paws-runner" else b"synthetic reviewed release file"
                member.size = len(content)
                member.mode = 0o755 if name in release.BINARIES or name.startswith("deploy/issue-vm/") and name.endswith(".sh") else 0o644
                archive.addfile(member, io.BytesIO(content))
        self.systemctl = FakeSystemctl()
        self.order = []

    def tearDown(self):
        self.temporary.cleanup()

    def record(self, step, result=None):
        def call(*arguments, **options):
            self.order.append(step)
            return result
        return call

    def build(self, version="0.1.75"):
        """deb-package.py build with dpkg-deb replaced: returns the files and control files it would pack."""
        package = load("deb-package")
        built = {}

        def verified(arguments, staging):
            return {"version": version, "platform": "linux-x64", "artifactSha256": "digest"}, self.artifact, "apt"

        def dpkg_deb(command, **options):
            tree = pathlib.Path(command[-2])
            built.update({str(path.relative_to(tree)): path for path in tree.rglob("*") if path.is_file()})
            built["copy"] = self.root / "built"
            shutil.copytree(tree, built["copy"], symlinks=True)
            pathlib.Path(command[-1]).write_bytes(b"deb")

        with mock.patch.object(package.release, "verify_release", verified), mock.patch.object(package.subprocess, "run", dpkg_deb):
            package.build(SimpleNamespace(output=str(self.root / "output")))
        copy = built.pop("copy")
        return package, {name: copy / name for name in built}

    def test_the_package_puts_the_runner_in_place_and_its_units_in_usr_lib(self):
        package, built = self.build()
        self.assertEqual(built["opt/paws-runner/VERSION"].read_text(), "0.1.75\n")
        self.assertEqual(built["opt/paws-runner/bin/paws-runner"].read_bytes(), release.RUNNER_LAUNCHER)
        for name in release.BINARIES:
            self.assertEqual(stat.S_IMODE(built["opt/paws-runner/" + name].stat().st_mode), 0o755, name)
        self.assertIn("opt/paws-runner/src/runner-cli/main.ts", built)
        self.assertIn("opt/paws-runner/package.json", built)
        for name in release.ASSETS | release.VM_HOST_ASSETS:
            if name.endswith((".service", ".socket", ".path")):
                self.assertEqual(built["usr/lib/systemd/system/" + name].read_bytes(), b"synthetic reviewed release file", name)
        self.assertEqual({name for name in built if name.startswith(("usr/lib/sysusers.d/", "usr/lib/tmpfiles.d/"))}, {"usr/lib/sysusers.d/paws-runner.conf", "usr/lib/tmpfiles.d/paws-runner.conf"})
        self.assertIn("opt/paws-runner/deploy/linux/paws-runner.polkit", built)
        for name in ("paws-issue-vm.polkit", "paws-issue-vm.sysusers", "image.env", "provision.sh", "seal.sh"):
            self.assertIn("opt/paws-runner/deploy/issue-vm/" + name, built)
        for name in ("vm.sh", "base-disk.sh"):
            self.assertEqual(stat.S_IMODE(built["opt/paws-runner/deploy/issue-vm/" + name].stat().st_mode), 0o755, name)
        deploy = pathlib.Path(sys.argv[1]).parent
        for name in ("deb-control.py", "install.py", "release.py", "vm-host.py"):
            self.assertEqual(built["usr/lib/paws-runner-package/" + name].read_text(), (deploy / name).read_text())
        self.assertTrue(os.access(built["usr/lib/paws-runner-package/dockerd-rootless.sh"], os.X_OK))
        self.assertEqual({name for name in built if name.startswith("DEBIAN/")}, {"DEBIAN/control", "DEBIAN/postinst", "DEBIAN/prerm", "DEBIAN/postrm"})
        self.assertFalse([name for name in built if name.startswith(("etc/", "opt/paws-runner/releases", "opt/paws-runner/current")) or pathlib.Path(name).name in ("artifact.tar", "manifest.json", "admission.json")])
        self.assertEqual((built["DEBIAN/postinst"].read_text(), built["DEBIAN/prerm"].read_text(), built["DEBIAN/postrm"].read_text()), (package.postinst(), package.prerm(), package.postrm()))
        control = built["DEBIAN/control"].read_text()
        self.assertIn("\nVersion: 0.1.75\n", control)
        self.assertNotIn("\nRecommends:", control)

    def test_two_releases_differ_only_in_their_files_and_version(self):
        _, first = self.build("0.1.75")
        shutil.rmtree(self.root / "built")
        _, second = self.build("0.1.76")
        self.assertEqual(set(first), set(second))
        self.assertEqual(second["opt/paws-runner/VERSION"].read_text(), "0.1.76\n")

    def maintainer(self, script, *arguments):
        package = load("deb-package")
        host = self.root / "host"
        installed = host / "usr/lib/paws-runner-package"
        installed.mkdir(parents=True, exist_ok=True)
        calls = self.root / "calls"
        calls.touch()
        (installed / "deb-control.py").write_text(f"import sys\nopen({str(calls)!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n")
        bin = self.root / "bin"
        bin.mkdir(exist_ok=True)
        (bin / "systemctl").write_text(f'#!/bin/sh\nprintf "systemctl %s\\n" "$*" >> {shlex.quote(str(calls))}\n')
        (bin / "systemctl").chmod(0o755)
        path = self.root / f"paws-runner.{script}"
        path.write_text(getattr(package, script)(str(host)))
        result = subprocess.run(["/bin/sh", str(path), *arguments], env={"PATH": f"{bin}:/usr/bin:/bin", "LANG": "C"}, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        lines = calls.read_text().splitlines()
        calls.write_text("")
        return lines

    def test_an_upgrade_leaves_the_runner_running_until_postinst_restarts_it(self):
        self.assertEqual(self.maintainer("prerm", "upgrade", "0.1.76"), [])
        self.assertEqual(self.maintainer("postinst", "configure", "0.1.75"), ["configure"])
        self.assertEqual(self.maintainer("postinst", "abort-upgrade", "0.1.76"), [])

    def test_removing_the_package_stops_the_runner_and_its_watchers_first(self):
        self.assertEqual(self.maintainer("prerm", "remove"), [
            "systemctl disable --now -- paws-runner.service paws-runner-agents.path paws-runner-packages.path",
            "systemctl stop -- paws-runner-agents.service paws-runner-packages.service paws-agent@*.service",
            "systemctl stop -- paws-issue-vm@*.service paws-issue-vm-sleep-check@*.service",
        ])

    def patches(self):
        installer = self.installer
        return [
            mock.patch.object(self.deb, "write_apt_source", lambda: self.apt_source(str(self.root))),
            mock.patch.object(self.deb, "configure_user_namespaces", self.record("user-namespaces")),
            mock.patch.object(self.deb, "configure_runtime_path", lambda: None),
            mock.patch.object(installer, "BASE", self.base),
            mock.patch.object(installer, "STATE", self.state),
            mock.patch.object(installer, "VM_HOST", self.root / "etc/paws-runner/vm-host"),
            mock.patch.object(installer, "ISSUE_VM", self.root / "etc/paws-runner/issue-vm"),
            mock.patch.object(installer, "write_atomic", lambda path, content, mode: path.write_bytes(content)),
            mock.patch.object(installer, "set_up_host", lambda role: self.order.append(("host", role))),
            mock.patch.object(installer.release, "command", self.systemctl),
            mock.patch.object(installer, "configure_docker_access", self.record("docker", {"status": "absent"})),
            mock.patch.object(installer, "configure_runner_linger", self.record("linger", {"status": "enabled"})),
            mock.patch.object(self.deb.vm_host, "update_reported", lambda: self.systemctl(["vm-host", "update"]) or {"hypervisor": {"cloud-hypervisor": "kept"}}),
        ]

    def configure(self, *extra):
        output = io.StringIO()
        with contextlib.ExitStack() as stack:
            for patch in [*self.patches(), *extra]:
                stack.enter_context(patch)
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            stack.enter_context(contextlib.redirect_stdout(output))
            self.deb.configure()
        return json.loads(output.getvalue().strip().splitlines()[-1])

    def image(self):
        return [
            mock.patch.object(self.deb, "SYSTEMD_RUNTIME", self.root / "systemd"),
            mock.patch.object(self.installer, "RUNNER_CONFIG", self.root / "config.json"),
            mock.patch.dict(os.environ, {"PAWS_RUNNER_BUILD_IMAGE": "1"}),
        ]

    def test_image_install_enables_the_watchers_without_a_running_systemd(self):
        installed = self.configure(*self.image())
        self.assertEqual(installed, {"installed": True, "version": "1.2.3", "role": "issue-vm"})
        self.assertTrue((self.state / "image-installed").is_file())
        self.assertEqual(self.systemctl.calls, [("--root=/", "enable", "paws-runner-packages.path", "paws-runner-agents.path")])
        self.assertEqual(self.order, [("host", "issue-vm")])
        self.assertEqual((self.root / "etc/apt/sources.list.d/paws.sources").read_text(), APT_SOURCE)

    def test_image_install_refuses_a_root_with_a_running_systemd(self):
        (self.root / "systemd").mkdir()
        with self.assertRaisesRegex(ValueError, "fresh root filesystem"):
            self.configure(*self.image())
        self.assertEqual((self.order, self.systemctl.calls), ([], []))

    def configured_sources(self, existing):
        sources = self.root / "etc/apt/sources.list.d"
        sources.mkdir(parents=True)
        for name, content in existing.items():
            (sources / name).write_bytes(content)
        self.configure()
        return {path.name: path.read_bytes() for path in sources.iterdir()}

    def test_configure_adds_the_apt_source_where_no_paws_source_exists(self):
        self.assertEqual(self.configured_sources({}), {"paws.sources": APT_SOURCE.encode()})
        self.assertEqual(stat.S_IMODE((self.root / "etc/apt/sources.list.d/paws.sources").stat().st_mode), 0o644)

    def test_configure_leaves_an_existing_paws_list_alone(self):
        existing = {"paws.list": b"deb [signed-by=/usr/share/keyrings/paws.gpg] https://mirror.example/apt stable main\n"}
        self.assertEqual(self.configured_sources(existing), existing)

    def test_configure_leaves_an_edited_apt_source_alone(self):
        existing = {"paws.sources": b"Types: deb\nURIs: https://mirror.example/apt\n"}
        self.assertEqual(self.configured_sources(existing), existing)

    def test_purge_removes_only_an_unchanged_apt_source_once_the_control_plane_is_gone(self):
        source = self.root / "etc/apt/sources.list.d/paws.sources"
        script = self.root / "postrm"
        script.write_text(load("deb-package").postrm(str(self.root)))
        purge = lambda action="purge": subprocess.run(["/bin/sh", str(script), action], env={"PATH": "/usr/bin:/bin", "LANG": "C"}, capture_output=True, check=True, timeout=30)
        assert_apt_source_purge(self, self.root, source, purge, self.root / "usr/lib/paws/paws")

    def test_purge_removes_the_install_state_and_configuration(self):
        vm_files = ("etc/polkit-1/rules.d/60-paws-issue-vm.rules", "etc/sysusers.d/paws-issue-vm.conf")
        for name in ("var/lib/paws-runner-install/docker-group.json", "etc/paws-runner/config.json", "etc/paws-runner/vm-host", "opt/paws-runner/plugin-agents/claude/package.json", "etc/polkit-1/rules.d/50-paws-runner.rules", "var/lib/paws-agent/kept", "var/lib/paws-issue-vm/host/cloud-hypervisor", "var/lib/paws-issue-vm/paws-issue-vm-20261017-runner-1.2.3-amd64.raw", "var/lib/paws-issue-vm-disks/01JVM00000000000000000000A-30-4.qcow2", *vm_files):
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_text("x")
        script = self.root / "postrm"
        script.write_text(load("deb-package").postrm(str(self.root)))
        run = lambda action: subprocess.run(["/bin/sh", str(script), action], env={"PATH": "/usr/bin:/bin", "LANG": "C"}, capture_output=True, check=True, timeout=30)
        run("remove")
        self.assertFalse((self.root / "opt/paws-runner").exists())
        self.assertFalse((self.root / "etc/polkit-1/rules.d/50-paws-runner.rules").exists())
        for name in vm_files:
            self.assertFalse((self.root / name).exists(), name)
        self.assertTrue((self.root / "etc/paws-runner/config.json").exists())
        self.assertTrue((self.root / "etc/paws-runner/vm-host").exists())
        run("purge")
        self.assertFalse((self.root / "etc/paws-runner/config.json").exists())
        self.assertFalse((self.root / "etc/paws-runner/vm-host").exists())
        self.assertFalse((self.root / "var/lib/paws-runner-install").exists())
        self.assertFalse((self.root / "var/lib/paws-issue-vm/host").exists())
        for name in ("var/lib/paws-agent/kept", "var/lib/paws-issue-vm/paws-issue-vm-20261017-runner-1.2.3-amd64.raw", "var/lib/paws-issue-vm-disks/01JVM00000000000000000000A-30-4.qcow2"):
            self.assertTrue((self.root / name).exists(), name)

    @unittest.skipUnless(shutil.which("dpkg-deb"), "dpkg-deb is required to build the package")
    def test_the_built_package_ships_the_archive_keyring(self):
        package = load("deb-package")

        def verified(arguments, staging):
            return {"version": "0.1.75", "platform": "linux-x64", "artifactSha256": "digest"}, self.artifact, "apt"

        with mock.patch.object(package.release, "verify_release", verified):
            destination = package.build(SimpleNamespace(output=str(self.root / "output")))
        assert_ships_keyring(self, destination, self.root / "extracted")

    def marker(self, name):
        path = self.root / "etc/paws-runner" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()

    def test_configure_on_an_issue_vm_sets_up_its_agents_then_restarts_a_running_runner(self):
        self.marker("issue-vm")
        installed = self.configure()
        self.assertEqual((installed["role"], installed["version"]), ("issue-vm", "1.2.3"))
        self.assertEqual(self.order, [("host", "issue-vm"), "docker", "linger", "user-namespaces"])
        self.assertNotIn("vmHost", installed)
        self.assertEqual(self.systemctl.calls, [
            ("daemon-reload",),
            ("enable", "--now", "--", "paws-runner-packages.path"),
            ("enable", "--now", "--", "paws-runner-agents.path"),
            ("try-restart", "--", "paws-runner.service"),
        ])

    def test_configure_on_a_vm_host_sets_up_nothing_for_agents(self):
        self.marker("vm-host")
        with mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "grant"}):
            installed = self.configure()
        self.assertEqual(installed, {"installed": True, "version": "1.2.3", "role": "vm-host", "vmHost": {"hypervisor": {"cloud-hypervisor": "kept"}}})
        self.assertEqual(self.order, [("host", "vm-host")])
        self.assertEqual(self.systemctl.calls, [("daemon-reload",), ("vm-host", "update"), ("try-restart", "--", "paws-runner.service")])

    def test_a_vm_host_upgrade_restarts_the_runner_on_the_new_release(self):
        self.marker("vm-host")
        self.assertEqual(self.configure()["version"], "1.2.3")
        (self.base / "VERSION").write_text("1.2.4\n")
        self.assertEqual(self.configure()["version"], "1.2.4")
        self.assertEqual(self.systemctl.calls.count(("try-restart", "--", "paws-runner.service")), 2)
        self.assertNotIn("stop", self.systemctl.verbs())

    def test_a_version_file_without_a_release_stops_configure(self):
        (self.base / "VERSION").write_text("1.2\n")
        with self.assertRaisesRegex(ValueError, "does not hold a runner release version"):
            self.configure()
        self.assertNotIn(("try-restart", "--", "paws-runner.service"), self.systemctl.calls)

    def test_a_machine_with_both_markers_is_refused_before_anything_changes(self):
        self.marker("vm-host")
        self.marker("issue-vm")
        with self.assertRaisesRegex(ValueError, "A machine is a VM host or an issue VM"):
            self.configure()
        self.assertEqual((self.order, self.systemctl.calls), ([], []))
        self.assertFalse((self.root / "etc/apt/sources.list.d").exists())


class RunnerPackages(unittest.TestCase):
    def setUp(self):
        self.installer = load("install")
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = pathlib.Path(temporary.name)
        self.requests = self.root / "package-requests.json"
        self.status = self.root / "package-status.json"
        self.stamp = self.root / "apt-update"
        self.installed = {"git": "1.0"}
        self.apt_calls = []

    def fake_command(self, args):
        command, *arguments = args
        if command == "/usr/bin/dpkg-query":
            name = arguments[-1]
            version = self.installed.get(name)
            return SimpleNamespace(returncode=0 if version else 1, stdout=f"install ok installed\t{version}\n" if version else "")
        self.assertEqual(command, "/usr/bin/apt-get")
        self.apt_calls.append(arguments)
        if arguments[0] == "install":
            selector = arguments[-1]
            self.assertTrue(selector.startswith("^") and selector.endswith("$"))
            name = selector[1:-1].replace("[.]", ".").replace("[+]", "+")
            if name == "unavailable":
                return SimpleNamespace(returncode=100)
            self.installed[name] = "2.0"
        return SimpleNamespace(returncode=0)

    def test_installs_only_missing_packages_and_records_each_result(self):
        def reconcile(names):
            self.requests.write_text(json.dumps(names))
            with mock.patch.object(self.installer, "package_command", self.fake_command), mock.patch.object(self.installer.os, "access", return_value=True), mock.patch.object(self.installer, "APT_PERIODIC_STAMP", self.root / "periodic"), mock.patch.object(self.installer, "write_atomic", side_effect=lambda path, data, mode: path.write_bytes(data)):
                self.installer.process_package_requests(self.requests, self.status, self.stamp)
            return json.loads(self.status.read_text())

        self.assertEqual(reconcile(["git", "libc6-dev", "--remove", "unavailable", "libc6-dev"]), [
            {"name": "git", "state": "installed", "version": "1.0", "error": None},
            {"name": "libc6-dev", "state": "installed", "version": "2.0", "error": None},
            {"name": "--remove", "state": "failed", "version": None, "error": "invalid package name"},
            {"name": "unavailable", "state": "failed", "version": None, "error": "apt-get install failed (exit 100)"},
        ])
        self.assertEqual([args[-1] for args in self.apt_calls], [
            "update", "^libc6-dev$", "^unavailable$",
        ])
        self.assertIn("--no-remove", self.apt_calls[1])
        self.assertIn("--no-install-recommends", self.apt_calls[1])
        reconcile(["git", "libc++1.0"])
        self.assertEqual(self.apt_calls[-1][-1], "^libc[+][+]1[.]0$")
        self.assertEqual(sum(args[-1] == "update" for args in self.apt_calls), 1)
        self.assertIn("libc6-dev", self.installed)
        self.assertEqual(reconcile([]), [])

    def test_systems_without_apt_report_failure(self):
        self.requests.write_text('["libc6-dev"]')
        with mock.patch.object(self.installer.os, "access", return_value=False), mock.patch.object(self.installer, "package_command") as command:
            self.installer.process_package_requests(self.requests, self.status, self.stamp)
        command.assert_not_called()
        self.assertEqual(json.loads(self.status.read_text()), [
            {"name": "libc6-dev", "state": "failed", "version": None, "error": "this runner's OS has no apt"},
        ])


class AgentUnit(unittest.TestCase):
    def setUp(self):
        self.installer = load("install")
        self.assets = pathlib.Path(sys.argv[1]).parent

    def unit(self, name):
        keys = {}
        for line in (self.assets / name).read_text().splitlines():
            if "=" in line and not line.startswith(("#", "[")):
                key, value = line.split("=", 1)
                keys.setdefault(key, []).append(value)
        return keys

    def test_the_polkit_rule_ships_and_installs_into_polkit_rules(self):
        self.assertIn("paws-runner.polkit", self.installer.release.ASSETS)
        self.assertEqual(self.installer.ROLE_FILES["paws-runner.polkit"], pathlib.Path("/etc/polkit-1/rules.d/50-paws-runner.rules"))
        self.assertEqual(load("deb-package").payload_path("deploy/linux/paws-agent@.service"), "usr/lib/systemd/system/paws-agent@.service")

    def test_nothing_on_the_host_runs_as_a_second_account(self):
        for name in self.installer.release.ASSETS:
            path = self.assets / name
            if name.endswith((".service", ".sysusers", ".tmpfiles", ".polkit")):
                self.assertNotRegex(path.read_text(), r"(User|Group|SupplementaryGroups)=paws-(agent|results)|^[ugm] paws-(agent|results)|paws-agent paws-|paws-results", name)
        self.assertEqual([line.split()[1] for line in (self.assets / "paws-runner.sysusers").read_text().splitlines() if line[:1] in "ugm" and line], ["paws-runner"])
        self.assertNotIn("SupplementaryGroups", self.unit("paws-runner.service"))

    def test_tmpfiles_makes_the_agent_environment_directory(self):
        lines = (self.assets / "paws-runner.tmpfiles").read_text().splitlines()
        self.assertIn("d /run/paws-runner/agent 0700 paws-runner paws-runner -", lines)
        self.assertLess(lines.index("d /run/paws-runner 0755 root root -"), lines.index("d /run/paws-runner/agent 0700 paws-runner paws-runner -"))

    def test_the_agent_unit_runs_as_paws_runner_and_can_gain_no_rights(self):
        unit = self.unit("paws-agent@.service")
        self.assertEqual((unit["User"], unit["Group"]), (["paws-runner"], ["paws-runner"]))
        self.assertEqual((unit["NoNewPrivileges"], unit["CapabilityBoundingSet"]), (["yes"], [""]))
        self.assertEqual((unit["KillMode"], unit["PrivateTmp"], unit["UMask"]), (["control-group"], ["yes"], ["0077"]))
        self.assertIn("HOME=/var/lib/paws-agent", unit["Environment"])
        for key in ("StateDirectory", "RuntimeDirectory", "PermissionsStartOnly", "ExecStartPre", "ExecStopPost"):
            self.assertNotIn(key, unit)
        self.assertIn("-/run/paws-runner/agent", self.unit("paws-runner.service")["ReadWritePaths"])

    def test_systemd_opens_no_file_that_an_agent_can_replace(self):
        # Why: systemd opens these as root, and agents write to /run/paws-runner/agent.
        unit = self.unit("paws-agent@.service")
        self.assertNotIn("EnvironmentFile", unit)
        for key in ("StandardInput", "StandardOutput", "StandardError"):
            self.assertNotRegex("".join(unit.get(key, [])), "file:|append:|truncate:")

    def start(self, execution, folder):
        """Run the unit's ExecStart the way systemd does, with the agent folder and the runner command replaced."""
        runner = folder / "paws-runner"
        runner.write_text('#!/bin/sh\nprintf "%s|" "$@"\necho "resume=${PAWS_RESUME-} value=${VALUE-}"\n')
        runner.chmod(0o755)
        line = self.unit("paws-agent@.service")["ExecStart"][0].replace("$$", "$").replace("%i", execution)
        line = line.replace("/run/paws-runner/agent", str(folder)).replace("/opt/paws-runner/bin/paws-runner", str(runner))
        return subprocess.run(shlex.split(line), env={"PATH": "/usr/bin:/bin"}, capture_output=True, timeout=30)

    def test_the_agent_unit_takes_its_launch_from_the_runner(self):
        execution = "01K00000000000000000000000"
        with tempfile.TemporaryDirectory() as temporary:
            folder = pathlib.Path(temporary)
            (folder / f"{execution}.env").write_text("PAWS_RESUME='--resume'\nVALUE='two words $HOME'\n")
            result = self.start(execution, folder)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
            self.assertEqual((folder / f"{execution}.log").read_text(), f"runner|worker|--execution-id|{execution}|--resume|resume=--resume value=two words $HOME\n")
            (folder / f"{execution}.env").write_text("VALUE=''\n")
            self.start(execution, folder)
            self.assertIn(f"runner|worker|--execution-id|{execution}|resume= value=\n", (folder / f"{execution}.log").read_text())
            self.assertNotEqual(self.start("01K00000000000000000000001", folder).returncode, 0)


class RunnerRoles(unittest.TestCase):
    """set_up_host and the role's files against a fake root, once for each role marker."""

    AGENT_UNITS = {"paws-agent@.service", "paws-runner-agents.path", "paws-runner-agents.service", "paws-runner-packages.path", "paws-runner-packages.service"}

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-runner-roles-")
        self.root = pathlib.Path(self.temporary.name)
        self.installer = load("install")
        self.assets = pathlib.Path(sys.argv[1]).parent
        self.packaged = self.root / "opt/paws-runner/deploy/linux"
        self.packaged.mkdir(parents=True)
        (self.packaged / "paws-runner.polkit").write_text("new rule\n")
        (self.root / "opt/paws-runner/deploy/issue-vm").mkdir()
        for name in ("paws-issue-vm.polkit", "paws-issue-vm.sysusers"):
            (self.root / "opt/paws-runner/deploy/issue-vm" / name).write_text(name + "\n")
        self.role_files = {name: self.root / target.relative_to("/") for name, target in self.installer.ROLE_FILES.items()}
        self.rule = self.role_files["paws-runner.polkit"]
        self.vm_files = {name: path for name, path in self.role_files.items() if name != "paws-runner.polkit"}
        self.systemctl = FakeSystemctl()

    def tearDown(self):
        self.temporary.cleanup()

    def marker(self, name):
        path = self.root / "etc/paws-runner" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()

    def directory(self, path, mode=0o755):
        (path if path.is_relative_to(self.root) else self.root / path.relative_to("/")).mkdir(parents=True, exist_ok=True)

    def write(self, path, content, mode):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    def set_up(self):
        installer = self.installer
        errors = io.StringIO()
        with contextlib.ExitStack() as stack:
            for name, value in (("BASE", self.root / "opt/paws-runner"), ("VM_HOST", self.root / "etc/paws-runner/vm-host"), ("ISSUE_VM", self.root / "etc/paws-runner/issue-vm"), ("ROLE_FILES", self.role_files), ("root_directory", self.directory), ("write_atomic", self.write), ("validate_state_directories", lambda runner: self.systemctl(["validate"])), ("runner_account", lambda: None)):
                stack.enter_context(mock.patch.object(installer, name, value))
            stack.enter_context(mock.patch.object(installer.release, "command", self.systemctl))
            stack.enter_context(contextlib.redirect_stderr(errors))
            installer.set_up_host(installer.machine_role())
        return [json.loads(line) for line in errors.getvalue().splitlines() if line.startswith('{"event": "runner_role"')]

    def test_only_polkit_rules_and_the_vm_account_belong_to_one_role(self):
        everything = release.ASSETS | release.VM_HOST_ASSETS
        vm_only = {"paws-issue-vm.polkit", "paws-issue-vm.sysusers"}
        self.assertLessEqual(set(release.ASSET_ROLES), everything)
        self.assertEqual(set(release.ASSET_ROLES), set(self.installer.ROLE_FILES))
        self.assertEqual(release.role_assets("issue-vm"), everything - vm_only)
        self.assertEqual(release.role_assets("vm-host"), everything - {"paws-runner.polkit"})
        self.assertEqual({str(path) for path in self.installer.ROLE_FILES.values()}, {"/etc/polkit-1/rules.d/50-paws-runner.rules", "/etc/polkit-1/rules.d/60-paws-issue-vm.rules", "/etc/sysusers.d/paws-issue-vm.conf"})
        with self.assertRaisesRegex(ValueError, "Unknown runner role"):
            release.role_assets("personal")

    def test_the_vm_units_start_only_on_a_vm_host_and_run_the_packaged_scripts(self):
        folder = self.assets.parent / "issue-vm"
        units = [name for name in release.VM_HOST_ASSETS if name.endswith(".service")]
        self.assertEqual(len(units), 2)
        for name in units:
            text = (folder / name).read_text()
            self.assertIn("ConditionPathExists=/etc/paws-runner/vm-host", text.split("[Unit]\n")[1].split("\n[")[0].splitlines(), name)
            commands = [line.split("=", 1)[1].lstrip("+") for line in text.splitlines() if line.startswith("Exec")]
            self.assertTrue(commands, name)
            for command in commands:
                self.assertRegex(command, r"^/opt/paws-runner/deploy/issue-vm/vm\.sh ", name)
        self.assertIn("lib=${PAWS_ISSUE_VM_LIB:-/var/lib/paws-issue-vm/host}", (folder / "vm.sh").read_text().splitlines())

    def test_the_agent_units_do_not_start_on_a_vm_host(self):
        for name in self.AGENT_UNITS:
            self.assertIn("ConditionPathExists=!/etc/paws-runner/vm-host", (self.assets / name).read_text().split("[Unit]\n")[1].split("\n[")[0].splitlines(), name)

    def test_the_account_and_its_folders_come_from_the_files_in_usr_lib(self):
        self.set_up()
        self.assertEqual(self.systemctl.calls[:3], [("/usr/bin/systemd-sysusers", "/usr/lib/sysusers.d/paws-runner.conf"), ("/usr/bin/systemd-tmpfiles", "--create", "/usr/lib/tmpfiles.d/paws-runner.conf"), ("validate",)])

    def test_an_issue_vm_or_a_machine_without_a_marker_gets_the_agent_rule(self):
        for marker in ("issue-vm", None):
            with self.subTest(marker=marker):
                if marker:
                    self.marker(marker)
                for path in self.vm_files.values():
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text("left by an earlier install\n")
                self.assertEqual(self.set_up(), [{"event": "runner_role", "role": "issue-vm", "files": [str(self.rule)]}])
                self.assertEqual(self.rule.read_text(), "new rule\n")
                self.assertEqual([path for path in self.vm_files.values() if path.exists()], [])
                self.assertNotIn(("/usr/bin/systemd-sysusers", str(self.role_files["paws-issue-vm.sysusers"])), self.systemctl.calls)

    def test_a_vm_host_gets_its_vm_rules_and_account_and_loses_the_agent_rule(self):
        self.marker("vm-host")
        self.rule.parent.mkdir(parents=True)
        self.rule.write_text("old\n")
        self.assertEqual(self.set_up(), [{"event": "runner_role", "role": "vm-host", "files": sorted(str(path) for path in self.vm_files.values())}])
        self.assertFalse(self.rule.exists())
        for name, path in self.vm_files.items():
            self.assertEqual(path.read_text(), name + "\n")
        self.assertEqual(self.systemctl.calls[-1], ("/usr/bin/systemd-sysusers", str(self.role_files["paws-issue-vm.sysusers"])))
        self.set_up()
        self.assertFalse(self.rule.exists())

    def test_a_machine_with_both_markers_is_refused(self):
        self.marker("vm-host")
        self.marker("issue-vm")
        with self.assertRaisesRegex(ValueError, "Both .*vm-host and .*issue-vm exist"):
            self.set_up()
        self.assertEqual((self.rule.exists(), self.systemctl.calls), (False, []))

    def test_removing_the_package_removes_what_any_role_may_have(self):
        script = load("deb-package").postrm()
        for target in self.installer.ROLE_FILES.values():
            self.assertIn(str(target), script)


class FakeDownloads:
    """urlopen for vm-host.py: serves the bytes of each URL and records what was asked for."""

    def __init__(self, files):
        self.files = files
        self.urls = []

    def __call__(self, url, timeout):
        self.urls.append(url)
        if url not in self.files:
            raise urllib.error.URLError("no route to " + url)
        return contextlib.closing(SimpleNamespace(read=lambda limit: self.files[url], close=lambda: None))


class VmHostSetup(unittest.TestCase):
    """vm-host init, update and status against a fake root, with base-disk.sh and the host tools stubbed."""

    HYPERVISOR = b"\x7fELF cloud hypervisor"
    FIRMWARE = b"firmware"

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-vm-host-")
        self.root = pathlib.Path(self.temporary.name)
        self.vm = load("vm-host")
        self.installer = self.vm.installer
        self.base = self.root / "opt/paws-runner"
        self.deploy = self.base / "deploy/issue-vm"
        self.deploy.mkdir(parents=True)
        (self.base / "VERSION").write_text("1.2.3\n")
        (self.base / "deploy/linux").mkdir()
        (self.base / "deploy/linux/paws-runner.polkit").write_text("agent rule\n")
        for name in ("paws-issue-vm.polkit", "paws-issue-vm.sysusers"):
            (self.deploy / name).write_text(name + "\n")
        self.pin(self.HYPERVISOR, self.FIRMWARE)
        self.arch = self.vm.architecture()
        self.log = self.root / "tools.log"
        self.log.touch()
        self.overlays = self.root / "var/lib/paws-issue-vm-disks"
        self.disks = self.root / "var/lib/paws-issue-vm"
        self.built = self.disks / f"paws-issue-vm-20261017-runner-0.1.149-{self.arch}.raw"
        self.script("base-disk.sh", f'mkdir -p "$3" && : > "$3/{self.built.name}"')
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for tool in ("mkfs.vfat", "mcopy", "qemu-img"):
            (self.bin / tool).write_text("#!/bin/sh\nexit 0\n")
            (self.bin / tool).chmod(0o755)
        self.linger = self.root / "var/lib/systemd/linger/paws-runner"
        self.linger.parent.mkdir(parents=True)
        self.linger.touch()
        self.role_files = {name: self.root / target.relative_to("/") for name, target in self.installer.ROLE_FILES.items()}
        self.rule = self.role_files["paws-runner.polkit"]
        self.rule.parent.mkdir(parents=True)
        self.rule.write_text("agent rule\n")
        self.marker = self.root / "etc/paws-runner/vm-host"
        self.image = self.root / "images/paws-issue-vm-20261017-runner-1.2.3-amd64.raw"
        self.image.parent.mkdir()
        self.image.write_bytes(b"base disk")
        self.systemctl = FakeSystemctl()
        self.downloads = FakeDownloads(self.urls(self.HYPERVISOR, self.FIRMWARE))

    def tearDown(self):
        self.temporary.cleanup()

    def pin(self, hypervisor, firmware):
        env = (REPOSITORY / "deploy/issue-vm/image.env").read_text()
        for key, content in (("CLOUD_HYPERVISOR_SHA256", hypervisor), ("CLOUDHV_FIRMWARE_SHA256", firmware)):
            env = re.sub(rf"^{key}_(amd64|arm64)=.*$", lambda match: f"{key}_{match.group(1)}={hashlib.sha256(content).hexdigest()}", env, flags=re.MULTILINE)
        (self.deploy / "image.env").write_text(env)

    def urls(self, hypervisor, firmware):
        pins = self.vm.hypervisor_pins(self.vm.read_image_env(REPOSITORY / "deploy/issue-vm/image.env"), self.vm.architecture())
        return {pins["cloud-hypervisor"][0]: hypervisor, pins["firmware.fd"][0]: firmware}

    def script(self, name, body):
        (self.deploy / name).write_text(f'#!/bin/sh\nprintf "%s %s\\n" {name} "$*" >> {shlex.quote(str(self.log))}\n{body}\n')
        (self.deploy / name).chmod(0o755)

    def directory(self, path, mode=0o755):
        path.mkdir(parents=True, exist_ok=True)
        path.chmod(mode)

    def write(self, path, content, mode, owner=None):
        self.systemctl.calls.append(("write", str(path.relative_to(self.root))))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        path.chmod(mode)

    def run_vm_host(self, step, *arguments, **options):
        vm, installer = self.vm, self.installer
        errors = io.StringIO()
        with contextlib.ExitStack() as stack:
            for target, name, value in (
                (installer, "BASE", self.base), (installer, "VM_HOST", self.marker), (installer, "ISSUE_VM", self.root / "etc/paws-runner/issue-vm"),
                (installer, "ROLE_FILES", self.role_files),
                (installer, "root_directory", self.directory), (installer, "write_atomic", self.write), (installer.release, "command", self.systemctl),
                (vm, "HOST_FILES", self.disks / "host"), (vm, "BASE_RECORD", self.disks / "host/base.json"), (vm, "BASE_DISKS", self.disks),
                (vm, "VM_STATE", self.root / "var/lib/paws-issue-vm-state"), (vm, "DISKS", self.overlays), (vm, "KVM", pathlib.Path("/dev/null")),
                (vm, "LINGER", self.linger), (vm, "TOOL_PATH", f"{self.bin}:/usr/bin:/bin"), (vm, "runner_ids", lambda: (os.getuid(), os.getgid())),
            ):
                stack.enter_context(mock.patch.object(target, name, value))
            stack.enter_context(mock.patch.dict(os.environ, {"PAWS_IMAGE_FILES": ""}))
            stack.enter_context(contextlib.redirect_stderr(errors))
            result = getattr(vm, step)(*arguments, **options)
        self.errors = errors.getvalue()
        return result

    def init(self, **options):
        return self.run_vm_host("init", opener=self.downloads, **options)

    def tools(self):
        lines = self.log.read_text().splitlines()
        self.log.write_text("")
        return lines

    def overlay(self, name, backing):
        """A qcow2 header that names its backing file, as qemu-img create writes it."""
        self.overlays.mkdir(parents=True, exist_ok=True)
        path = os.fsencode(str(backing))
        (self.overlays / name).write_bytes(b"QFI\xfb" + (3).to_bytes(4, "big") + (104).to_bytes(8, "big") + len(path).to_bytes(4, "big") + bytes(84) + path)

    def test_init_makes_a_vm_host_from_a_built_base_disk(self):
        report = self.init(image=str(self.image))
        self.assertEqual(report["baseDisk"], {"status": "created", "image": self.image.name, "runner": "1.2.3"})
        self.assertEqual((report["hypervisor"]["cloud-hypervisor"], report["hypervisor"]["firmware.fd"], report["restarted"], report["removedBaseDisks"]), ("installed", "installed", True, []))
        self.assertEqual(self.tools(), [])
        base = self.disks / self.image.name
        self.assertEqual((base.read_bytes(), stat.S_IMODE(base.stat().st_mode)), (b"base disk", 0o444))
        self.assertEqual(stat.S_IMODE(self.overlays.stat().st_mode), 0o711)
        host = self.disks / "host"
        self.assertEqual(((host / "cloud-hypervisor").read_bytes(), stat.S_IMODE((host / "cloud-hypervisor").stat().st_mode)), (self.HYPERVISOR, 0o755))
        self.assertEqual(((host / "firmware.fd").read_bytes(), stat.S_IMODE((host / "firmware.fd").stat().st_mode)), (self.FIRMWARE, 0o644))
        self.assertEqual(json.loads((host / "base.json").read_text()), {"image": self.image.name, "runner": "1.2.3", "retired": []})
        self.assertEqual(stat.S_IMODE((self.root / "var/lib/paws-issue-vm-state").stat().st_mode), 0o711)
        self.assertFalse(self.rule.exists())
        for name in ("paws-issue-vm.polkit", "paws-issue-vm.sysusers"):
            self.assertEqual(self.role_files[name].read_text(), name + "\n")
        self.assertTrue(self.marker.is_file())
        calls = [call for call in self.systemctl.calls if call[0] != "write" or call[1] == "etc/paws-runner/vm-host"]
        self.assertEqual(calls, [
            ("/usr/bin/systemd-sysusers", str(self.role_files["paws-issue-vm.sysusers"])),
            ("disable", "--now", "--", "paws-runner-agents.path", "paws-runner-packages.path"),
            ("/usr/bin/loginctl", "disable-linger", "paws-runner"),
            ("write", "etc/paws-runner/vm-host"),
            ("daemon-reload",),
            ("try-restart", "--", "paws-runner.service"),
        ])
        self.assertIn('"Network for microVMs"', self.errors)

    def test_a_second_init_changes_nothing_that_is_in_place(self):
        self.init(image=str(self.image))
        self.tools()
        self.linger.unlink()
        downloads, self.systemctl.calls = len(self.downloads.urls), []
        report = self.init()
        self.assertEqual(report["baseDisk"], {"status": "kept", "image": self.image.name, "runner": "1.2.3"})
        self.assertEqual((report["hypervisor"]["cloud-hypervisor"], report["hypervisor"]["firmware.fd"], report["restarted"]), ("kept", "kept", False))
        self.assertEqual((self.tools(), len(self.downloads.urls)), ([], downloads))
        self.assertNotIn(("try-restart", "--", "paws-runner.service"), self.systemctl.calls)
        self.assertNotIn("/usr/bin/loginctl", [call[0] for call in self.systemctl.calls])

    def test_build_makes_the_base_disk_once_for_its_pins(self):
        report = self.init(build=True)
        self.assertEqual(self.tools(), [f"base-disk.sh build --out {self.disks}"])
        self.assertEqual(report["baseDisk"], {"status": "created", "image": self.built.name, "runner": "0.1.149"})
        self.assertEqual(stat.S_IMODE(self.built.stat().st_mode), 0o444)
        self.assertEqual(self.init(build=True)["baseDisk"]["status"], "kept")
        self.assertEqual(self.tools(), [])

    def test_a_new_base_disk_leaves_the_old_one_until_no_overlay_names_it(self):
        self.init(image=str(self.image))
        old = self.disks / self.image.name
        unused = self.disks / "paws-issue-vm-20261017-runner-1.2.4-amd64.raw"
        unused.write_bytes(b"built, not used yet")
        self.overlay("01JVM00000000000000000000A-30-4.qcow2", old)
        report = self.init(build=True)
        self.assertEqual((report["baseDisk"]["status"], report["removedBaseDisks"]), ("replaced", []))
        self.assertTrue(old.exists())
        (self.overlays / "01JVM00000000000000000000A-30-4.qcow2").unlink()
        (self.overlays / ".01JVM00000000000000000000B-30-4.qcow2.part").write_bytes(b"QFI")
        self.assertEqual(self.run_vm_host("update", self.downloads)["removedBaseDisks"], [])
        (self.overlays / ".01JVM00000000000000000000B-30-4.qcow2.part").unlink()
        self.overlay("01JVM00000000000000000000C-30-4.qcow2", self.built)
        self.assertEqual(self.run_vm_host("update", self.downloads)["removedBaseDisks"], [self.image.name])
        self.assertEqual((old.exists(), self.built.exists(), unused.exists()), (False, True, True))
        self.assertEqual(json.loads((self.disks / "host/base.json").read_text())["retired"], [])
        self.assertEqual(self.run_vm_host("update", self.downloads)["removedBaseDisks"], [])

    def test_a_base_disk_never_takes_the_place_of_another_file_of_its_name(self):
        self.init(image=str(self.image))
        other = self.root / "elsewhere" / self.image.name
        other.parent.mkdir()
        other.write_bytes(b"another base disk")
        with self.assertRaisesRegex(ValueError, "exists and is another file"):
            self.init(image=str(other))
        self.assertEqual((self.disks / self.image.name).read_bytes(), b"base disk")
        odd = self.root / "elsewhere/base disk.raw"
        odd.write_bytes(b"x")
        with self.assertRaisesRegex(ValueError, "A base disk's name"):
            self.init(image=str(odd))

    def test_a_host_without_a_base_disk_needs_one(self):
        with self.assertRaisesRegex(ValueError, "Give --image or --build"):
            self.init()
        with self.assertRaisesRegex(ValueError, "No base disk at"):
            self.init(image=str(self.root / "missing.raw"))
        self.assertFalse(self.marker.exists())
        self.assertNotIn(("try-restart", "--", "paws-runner.service"), self.systemctl.calls)

    def test_a_missing_tool_or_an_issue_vm_is_refused_before_anything_changes(self):
        (self.bin / "qemu-img").unlink()
        with self.assertRaisesRegex(ValueError, r"A VM host needs qemu-img \(qemu-utils\)"):
            self.init(image=str(self.image))
        (self.bin / "qemu-img").write_text("#!/bin/sh\n")
        (self.bin / "qemu-img").chmod(0o755)
        (self.root / "etc/paws-runner").mkdir(parents=True)
        (self.root / "etc/paws-runner/issue-vm").touch()
        with self.assertRaisesRegex(ValueError, "this machine is an issue VM"):
            self.init(image=str(self.image))
        self.assertEqual((self.systemctl.calls, self.downloads.urls, self.tools()), ([], [], []))
        self.assertTrue(self.rule.exists())
        self.assertFalse(self.marker.exists())

    def test_a_download_with_another_checksum_is_not_installed(self):
        self.downloads = FakeDownloads(self.urls(b"something else", self.FIRMWARE))
        with self.assertRaisesRegex(ValueError, "Checksum mismatch for https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/"):
            self.init(image=str(self.image))
        self.assertFalse((self.disks / "host/cloud-hypervisor").exists())
        self.assertEqual((self.marker.exists(), self.tools()), (False, []))

    def test_the_hypervisor_and_firmware_can_come_from_a_folder(self):
        files = self.root / "files"
        files.mkdir()
        for url, content in self.urls(self.HYPERVISOR, self.FIRMWARE).items():
            (files / url.rpartition("/")[2]).write_bytes(content)
        result = self.run_vm_host("fetch_hypervisor", self.downloads, str(files))
        self.assertEqual((result["cloud-hypervisor"], result["firmware.fd"], self.downloads.urls), ("installed", "installed", []))

    def test_update_puts_newly_pinned_files_in_place_and_keeps_the_rest(self):
        self.init(image=str(self.image))
        self.pin(b"\x7fELF newer hypervisor", self.FIRMWARE)
        self.downloads = FakeDownloads(self.urls(b"\x7fELF newer hypervisor", self.FIRMWARE))
        report = self.run_vm_host("update", self.downloads)
        self.assertEqual((report["hypervisor"]["cloud-hypervisor"], report["hypervisor"]["firmware.fd"]), ("installed", "kept"))
        self.assertEqual((self.disks / "host/cloud-hypervisor").read_bytes(), b"\x7fELF newer hypervisor")
        self.assertEqual(len(self.downloads.urls), 1)
        self.assertEqual(report["baseDisk"], {"image": self.image.name, "runner": "1.2.3", "package": "1.2.3"})
        self.assertNotIn("Warning", self.errors)
        report = self.run_vm_host("update", self.downloads)
        self.assertEqual((report["hypervisor"]["cloud-hypervisor"], len(self.downloads.urls)), ("kept", 1))

    def test_update_warns_when_the_base_disk_carries_another_runner(self):
        self.init(image=str(self.image))
        (self.base / "VERSION").write_text("1.2.4\n")
        self.assertEqual(self.run_vm_host("update", self.downloads)["baseDisk"]["package"], "1.2.4")
        self.assertIn(f"The base disk {self.image.name} has runner 1.2.3, and this host runs 1.2.4", self.errors)

    def test_package_configuration_reports_a_failed_update_and_goes_on(self):
        self.downloads = FakeDownloads({})
        report = self.run_vm_host("update_reported", self.downloads)
        self.assertEqual(report["status"], "failed")
        self.assertIn("no route to", report["message"])
        self.assertIn("runner vm-host update to try again", self.errors)

    def test_status_reports_what_the_host_has(self):
        before = self.run_vm_host("status")
        self.init(image=str(self.image))
        self.overlay("01JVM00000000000000000000A-30-4.qcow2", self.disks / self.image.name)
        after = self.run_vm_host("status")
        self.assertEqual((before["vmHost"], before["hypervisor"]["cloud-hypervisor"], before["disks"]["exists"], before["baseDisk"]), (False, False, False, {"image": None, "runner": None}))
        self.assertEqual(after, {
            "vmHost": True,
            "kvm": True,
            "missingTools": [],
            "hypervisor": {"version": "v54.1", "cloud-hypervisor": True, "firmware.fd": True},
            "disks": {"exists": True, "overlays": 1},
            "baseDisk": {"image": self.image.name, "runner": "1.2.3"},
            "runner": "1.2.3",
        })


APT_SOURCE = "Types: deb\nURIs: https://get.paws.boo/apt\nSuites: stable\nComponents: main\nSigned-By: /usr/share/keyrings/paws-archive-keyring.gpg\n"
KEYRING = pathlib.Path(sys.argv[1]).with_name("paws-archive-keyring.gpg")


def assert_ships_keyring(test, destination, extracted):
    listing = subprocess.run(["dpkg-deb", "-c", str(destination)], check=True, capture_output=True, text=True).stdout
    test.assertRegex(listing, r"(?m)^-rw-r--r-- root/root +\d+ .* \./usr/share/keyrings/paws-archive-keyring\.gpg$")
    subprocess.run(["dpkg-deb", "-x", str(destination), str(extracted)], check=True)
    test.assertEqual((extracted / "usr/share/keyrings/paws-archive-keyring.gpg").read_bytes(), KEYRING.read_bytes())


def assert_apt_source_purge(test, root, source, run, other):
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_text(APT_SOURCE)
    run("remove")
    test.assertEqual(source.read_text(), APT_SOURCE)
    other.parent.mkdir(parents=True, exist_ok=True)
    other.write_text("installed")
    run()
    test.assertEqual(source.read_text(), APT_SOURCE)
    other.unlink()
    source.write_text(APT_SOURCE + "Enabled: no\n")
    run()
    test.assertEqual(source.read_text(), APT_SOURCE + "Enabled: no\n")
    source.write_text(APT_SOURCE)
    run()
    test.assertFalse(source.exists())


class ControlPlaneDebTests(unittest.TestCase):
    def test_unsigned_packages_and_layout(self):
        package = load("deb-package")
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            binary = root / "paws"
            binary.write_bytes(b"compiled fixture")
            for arch in ("amd64", "arm64"):
                destination = package.build_control_plane(SimpleNamespace(binary=binary, version="1.2.3", architecture=arch, output=root / arch))
                subprocess.run(["sha256sum", "-c", destination.with_suffix(".deb.sha256").name], cwd=destination.parent, check=True)
                extracted = root / ("extracted-" + arch)
                subprocess.run(["dpkg-deb", "-R", str(destination), str(extracted)], check=True)
                self.assertEqual((extracted / "usr/lib/paws/paws").read_bytes(), binary.read_bytes())
                self.assertEqual(os.readlink(extracted / "usr/bin/paws"), "../lib/paws/paws")
                self.assertEqual((extracted / "DEBIAN/conffiles").read_text(), "/etc/paws/control-plane.env\n")
                self.assertEqual(stat.S_IMODE((extracted / "etc/paws/control-plane.env").stat().st_mode), 0o600)
                self.assertIn('u paws - "Paws control plane"', (extracted / "usr/lib/sysusers.d/paws.conf").read_text())
                self.assertEqual((extracted / "usr/lib/tmpfiles.d/paws.conf").read_text(), "d /var/lib/paws 0700 paws paws -\n")
                self.assertIn("ExecStart=/usr/lib/paws/paws\n", (extracted / "usr/lib/systemd/system/paws.service").read_text())
                self.assertFalse(list(extracted.rglob("manifest*")))

    def test_upgrade_backup_pruning_and_postgres_skip(self):
        control = load("deb-control")
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            home = root / "var/lib/paws"
            (home / "pglite").mkdir(parents=True)
            (home / "pglite/data").write_text("database")
            config = root / "etc/paws/control-plane.env"
            config.parent.mkdir(parents=True)
            config.write_text("PAWS_DATABASE_URL=\nCUSTOM=preserved\n")
            commands = root / "commands"
            commands.mkdir()
            log = root / "log"
            for name in ("systemctl", "systemd-sysusers", "systemd-tmpfiles", "chown"):
                fake = commands / name
                fake.write_text(f'#!/bin/sh\nprintf "%s %s\\n" "{name}" "$*" >> "{log}"\n')
                if name == "systemctl":
                    with fake.open("a") as script:
                        script.write(f'case "$1" in start|stop) printf "%s" "$1" > "{root / "service-state"}" ;; esac\n')
                fake.chmod(0o755)
            environment = {**os.environ, "PATH": str(commands) + ":" + os.environ["PATH"]}
            scripts = control.control_plane_scripts(str(root))
            def run(name, *args):
                script = root / name
                script.write_text(scripts[name])
                subprocess.run(["sh", str(script), *args], env=environment, check=True)
            run("preinst", "install")
            self.assertFalse((home / "backups").exists())
            for version in ("1.0.0", "1.0.1", "1.0.2", "1.0.3"):
                run("preinst", "upgrade", version)
            backups = sorted((home / "backups").iterdir())
            self.assertEqual(len(backups), 3)
            self.assertFalse(any("1.0.0" in path.name for path in backups))
            self.assertTrue(all((path / "data").read_text() == "database" for path in backups))
            config.write_text("PAWS_DATABASE_URL=postgres://localhost/paws\nCUSTOM=preserved\n")
            saved = config.read_bytes()
            run("preinst", "upgrade", "1.0.4")
            self.assertEqual(sorted((home / "backups").iterdir()), backups)
            marker = root / "executed"
            for value in (
                "postgres://localhost/paws?sslmode=require&connect_timeout=10",
                "'postgres://localhost/paws?sslmode=require&connect_timeout=10'",
                '"postgres://localhost/paws?sslmode=require&connect_timeout=10"',
                f"$(touch {marker})",
                f"`touch {marker}`",
                "$PAWS_UNDEFINED_VARIABLE",
                "postgres://localhost/a path with spaces",
                "'postgres://localhost/a path with spaces'",
                '"postgres://localhost/a path with spaces"',
            ):
                config.write_text(f"\n # comment\n ; comment\nignored line\nPAWS_DATABASE_URL={value}\n # PAWS_DATABASE_URL=\n ; PAWS_DATABASE_URL=\nOTHER=$(touch {marker})\n")
                run("preinst", "upgrade", "1.0.5")
                self.assertEqual(sorted((home / "backups").iterdir()), backups)
                self.assertFalse(marker.exists())
            config.write_bytes(saved)
            run("postinst", "configure", "1.0.3")
            self.assertEqual(config.read_bytes(), saved)
            self.assertNotIn("systemctl enable", log.read_text())
            run("postinst", "configure")
            self.assertIn("systemctl enable paws.service", log.read_text())
            self.assertIn("systemctl start paws.service", log.read_text())
            empty_values = ("", "''", '""', "   ", "' '", '" "', "' \t '", '" \t "')
            for empty in empty_values:
                with self.subTest(backup_for=empty):
                    previous = set((home / "backups").iterdir())
                    config.write_text(f"PAWS_DATABASE_URL=postgres://localhost/earlier\n\n # comment\n ; comment\n PAWS_DATABASE_URL = {empty} \n")
                    run("preinst", "upgrade", "1.0.6")
                    current = list((home / "backups").iterdir())
                    self.assertEqual(len(current), 3)
                    added = set(current) - previous
                    self.assertEqual(len(added), 1)
                    self.assertEqual((added.pop() / "data").read_text(), "database")
            cp = commands / "cp"
            cp.write_text('#!/bin/sh\nfor destination do :; done\nmkdir -p "$destination"\nprintf incomplete > "$destination/partial"\nexit 28\n')
            cp.chmod(0o755)
            for empty in empty_values:
                with self.subTest(empty=empty):
                    config.write_text(f"PAWS_DATABASE_URL=postgres://localhost/earlier\n\n # comment\n ; comment\n PAWS_DATABASE_URL = {empty} \n")
                    log.write_text("")
                    previous = set((home / "backups").iterdir())
                    with self.assertRaises(subprocess.CalledProcessError) as failure:
                        run("preinst", "upgrade", "1.0.6")
                    self.assertEqual(failure.exception.returncode, 28)
                    self.assertEqual(set((home / "backups").iterdir()), previous)
                    self.assertEqual((root / "service-state").read_text(), "start")
                    self.assertEqual(log.read_text().splitlines(), ["systemctl stop paws.service", "systemctl start paws.service"])
                    log.write_text("")
                    run("preinst", "abort-upgrade", "1.0.6")
                    self.assertEqual(log.read_text().splitlines(), ["systemctl start paws.service"])

            cp.unlink()
            default_backups = set((home / "backups").iterdir())
            custom = root / "srv/custom paws"
            (custom / "pglite").mkdir(parents=True)
            (custom / "pglite/data").write_text("active database")
            config.write_text('PAWS_HOME="/srv/custom paws"\n')
            for version in ("2.0.0", "2.0.1", "2.0.2", "2.0.3"):
                run("preinst", "upgrade", version)
            custom_backups = list((custom / "backups").iterdir())
            self.assertEqual(len(custom_backups), 3)
            self.assertFalse(any(path.name.startswith("pglite-2.0.0-") for path in custom_backups))
            self.assertTrue(all((path / "data").read_text() == "active database" for path in custom_backups))
            self.assertEqual(set((home / "backups").iterdir()), default_backups)
            config.write_text('PAWS_HOME="/srv/custom paws"\nPAWS_DATABASE_URL=postgres://localhost/paws\n')
            run("preinst", "upgrade", "2.0.4")
            self.assertEqual(set((custom / "backups").iterdir()), set(custom_backups))
            config.write_text('PAWS_HOME="/srv/custom paws"\n')
            for command in ("find", "sort", "tail", "cut"):
                with self.subTest(pruning_failure=command):
                    failing = commands / command
                    failing.write_text("#!/bin/sh\nexit 29\n")
                    failing.chmod(0o755)
                    try:
                        with self.assertRaises(subprocess.CalledProcessError) as failure:
                            run("preinst", "upgrade", "2.0.5")
                        self.assertEqual(failure.exception.returncode, 29)
                        self.assertEqual((root / "service-state").read_text(), "start")
                        self.assertTrue(all(path.name.startswith("pglite-") for path in (custom / "backups").iterdir()))
                    finally:
                        failing.unlink()
            run("preinst", "upgrade", "2.0.6")
            self.assertEqual(len(list((custom / "backups").iterdir())), 3)
            config.unlink()
            run("preinst", "upgrade", "2.0.7")
            log.write_text("")
            run("postinst", "configure", "2.0.6")
            self.assertFalse(config.exists())
            self.assertNotIn("chown", log.read_text())
            self.assertNotIn("systemctl start", log.read_text())

    def control_plane_root(self, root):
        commands = root / "commands"
        commands.mkdir()
        for name in ("systemctl", "systemd-sysusers", "systemd-tmpfiles"):
            (commands / name).write_text("#!/bin/sh\n")
            (commands / name).chmod(0o755)
        scripts = load("deb-control").control_plane_scripts(str(root))
        def run(name, *args):
            script = root / name
            script.write_text(scripts[name])
            subprocess.run(["sh", str(script), *args], env={**os.environ, "PATH": f"{commands}:{os.environ['PATH']}"}, check=True)
        return run

    def test_configure_adds_the_apt_source_only_where_no_paws_source_exists(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            run = self.control_plane_root(root)
            sources = root / "etc/apt/sources.list.d"
            run("postinst", "configure")
            self.assertEqual((sources / "paws.sources").read_text(), APT_SOURCE)
            self.assertEqual(stat.S_IMODE((sources / "paws.sources").stat().st_mode), 0o644)
            (sources / "paws.sources").write_text("Types: deb\nURIs: https://mirror.example/apt\n")
            run("postinst", "configure", "1.0.0")
            self.assertEqual((sources / "paws.sources").read_text(), "Types: deb\nURIs: https://mirror.example/apt\n")
            (sources / "paws.sources").unlink()
            (sources / "paws.list").write_bytes(b"deb [signed-by=/usr/share/keyrings/paws.gpg] https://get.paws.boo/apt stable main\n")
            run("postinst", "configure", "1.0.0")
            self.assertEqual((sources / "paws.list").read_bytes(), b"deb [signed-by=/usr/share/keyrings/paws.gpg] https://get.paws.boo/apt stable main\n")
            self.assertEqual(sorted(path.name for path in sources.iterdir()), ["paws.list"])

    def test_configure_starts_the_service_when_the_apt_source_cannot_be_written(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            run = self.control_plane_root(root)
            log = root / "systemctl.log"
            (root / "commands/systemctl").write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> {shlex.quote(str(log))}\n')
            (root / "commands/chown").write_text("#!/bin/sh\n")
            (root / "commands/chown").chmod(0o755)
            (root / "etc/paws").mkdir(parents=True)
            (root / "etc/paws/control-plane.env").write_text("")
            (root / "etc/apt").write_text("")
            run("postinst", "configure")
            self.assertIn("start paws.service", log.read_text().splitlines())

    def test_purge_removes_only_an_unchanged_apt_source_once_the_runner_is_gone(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            run = self.control_plane_root(root)
            assert_apt_source_purge(self, root, root / "etc/apt/sources.list.d/paws.sources", lambda action="purge": run("postrm", action), root / "usr/lib/paws-runner-package/deb-control.py")

    @unittest.skipUnless(shutil.which("dpkg-deb"), "dpkg-deb is required to build the package")
    def test_the_built_package_ships_the_archive_keyring(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            (root / "paws").write_bytes(b"compiled fixture")
            destination = load("deb-package").build_control_plane(SimpleNamespace(binary=root / "paws", version="1.2.3", architecture="amd64", output=root / "output"))
            assert_ships_keyring(self, destination, root / "extracted")

    @unittest.skipUnless(shutil.which("gpg"), "gpg is required to generate a signing key")
    def test_publication_refuses_a_signing_key_the_shipped_keyring_does_not_hold(self):
        with tempfile.TemporaryDirectory(prefix="paws-gpg-", dir="/tmp") as temporary:
            root = pathlib.Path(temporary)
            home = root / "gnupg"
            home.mkdir(mode=0o700)
            gpg = lambda *args: subprocess.run(["gpg", "--batch", "--homedir", str(home), *args], check=True, capture_output=True).stdout
            gpg("--passphrase", "", "--quick-gen-key", "Throwaway <throwaway@example.invalid>", "ed25519", "sign", "1d")
            commands = root / "commands"
            commands.mkdir()
            log = root / "aws.log"
            (commands / "aws").write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> {shlex.quote(str(log))}\n')
            (commands / "aws").chmod(0o755)
            secrets = {name: "fixture" for name in ("PAWS_APT_R2_ACCOUNT_ID", "PAWS_APT_R2_ACCESS_KEY_ID", "PAWS_APT_R2_SECRET_ACCESS_KEY", "PAWS_APT_R2_BUCKET", "PAWS_APT_SIGNING_PASSPHRASE")}
            environment = {"PATH": f"{commands}:/usr/bin:/bin", "LANG": "C", "HOME": temporary, "PAWS_APT_SIGNING_KEY": gpg("--armor", "--export-secret-keys").decode(), **secrets}
            result = subprocess.run(["bash", str(KEYRING.with_name("publish-apt.sh")), "resign_only"], env=environment, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Refusing apt publication: the signing key differs from deploy/linux/paws-archive-keyring.gpg.", result.stderr)
            self.assertFalse(log.exists())
            subprocess.run(["gpgconf", "--homedir", str(home), "--kill", "gpg-agent"], check=False)


class ControlPlaneRpmTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("rpmbuild"), "rpmbuild is required to build the RPM")
    def test_packages_match_the_deb_layout(self):
        package = load("rpm-package")
        deb = load("deb-package")
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            binary = root / "paws"
            binary.write_bytes(b"compiled fixture")
            staged = root / "staged"
            deb.stage_control_plane(binary, staged)
            expected = sorted("/" + str(path.relative_to(staged)) for path in staged.rglob("*") if not path.is_dir() or path.is_symlink())
            for arch, rpm_arch in (("amd64", "x86_64"), ("arm64", "aarch64")):
                destination = package.build(SimpleNamespace(binary=binary, version="1.2.3", architecture=arch, output=root / arch))
                self.assertEqual(destination.name, f"paws-control-plane-1.2.3-1.{rpm_arch}.rpm")
                subprocess.run(["sha256sum", "-c", destination.name + ".sha256"], cwd=destination.parent, check=True)
                def query(*args):
                    return subprocess.run(["rpm", "-qp", *args, str(destination)], check=True, capture_output=True, text=True).stdout
                self.assertEqual(query("--qf", "%{NAME} %{VERSION} %{RELEASE} %{ARCH} %{FILEDIGESTALGO}"), f"paws-control-plane 1.2.3 1 {rpm_arch} 8")
                files = {}
                for line in query("--qf", "[%{FILENAMES} %{FILEMODES:octal} %{FILEUSERNAME}:%{FILEGROUPNAME} %{FILEFLAGS:fflags}\n]").splitlines():
                    name, mode, owner, *flags = line.split(" ")
                    files[name] = (mode, owner, "".join(flags))
                self.assertEqual(sorted(name for name, (mode, _, _) in files.items() if not mode.startswith("40")), expected)
                self.assertEqual(files["/etc/paws/control-plane.env"], ("100600", "root:paws", "cn"))
                self.assertEqual(files["/etc/paws"][0], "40755")
                self.assertEqual(files["/usr/lib/paws"][0], "40755")
                self.assertEqual(files["/usr/lib/paws/paws"][0], "100755")
                requires = set(query("--requires").splitlines())
                for name in ("systemd", "coreutils", "findutils", "libc.so.6()(64bit)", "libstdc++.so.6()(64bit)", "libgcc_s.so.1()(64bit)"):
                    self.assertIn(name, requires)
                extracted = root / ("extracted-" + arch)
                extracted.mkdir()
                archive = subprocess.run(["rpm2cpio", str(destination)], check=True, capture_output=True).stdout
                subprocess.run(["cpio", "-idm", "--quiet"], input=archive, cwd=extracted, check=True)
                self.assertEqual((extracted / "usr/lib/paws/paws").read_bytes(), binary.read_bytes())
                self.assertEqual(os.readlink(extracted / "usr/bin/paws"), "../lib/paws/paws")
                for name in ("usr/lib/systemd/system/paws.service", "usr/lib/sysusers.d/paws.conf", "usr/lib/tmpfiles.d/paws.conf", "etc/paws/control-plane.env"):
                    self.assertEqual((extracted / name).read_bytes(), (staged / name).read_bytes())
                scripts = query("--scripts")
                self.assertIn("systemd-sysusers --replace=/usr/lib/sysusers.d/paws.conf", scripts)
                self.assertIn("rpm -q --qf '%{VERSION}\\n' paws-control-plane", scripts)
                self.assertIn("date -u +%Y%m%dT%H%M%S%NZ", scripts)

    def test_scriptlets_install_upgrade_and_erase(self):
        package = load("rpm-package")
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            (root / "run/systemd/system").mkdir(parents=True)
            home = root / "var/lib/paws"
            config = root / "etc/paws/control-plane.env"
            config.parent.mkdir(parents=True)
            config.write_text("CUSTOM=preserved\n")
            commands = root / "commands"
            commands.mkdir()
            log = root / "log"
            for name in ("systemctl", "systemd-sysusers", "systemd-tmpfiles", "chown", "rpm"):
                fake = commands / name
                fake.write_text(f'#!/bin/sh\nprintf "%s %s\\n" "{name}" "$*" >> "{log}"\n' + ('cat >/dev/null\n' if name == "systemd-sysusers" else "") + ('printf "1.0.0\\n"\n' if name == "rpm" else ""))
                fake.chmod(0o755)
            environment = {**os.environ, "PATH": str(commands) + ":" + os.environ["PATH"]}
            scripts = package.scripts(str(root))
            def run(name, *args):
                log.write_text("")
                script = root / name
                script.write_text(scripts[name])
                subprocess.run(["sh", str(script), *args], env=environment, check=True)
                return log.read_text().splitlines()
            self.assertEqual(run("pre", "1"), [f"systemd-sysusers --replace={root}/usr/lib/sysusers.d/paws.conf -"])
            self.assertEqual(run("post", "1"), [f"systemd-tmpfiles --create {root}/usr/lib/tmpfiles.d/paws.conf", f"chown root:paws {config}", "systemctl daemon-reload", "systemctl enable paws.service"])
            self.assertEqual(run("posttrans", "0"), ["systemctl daemon-reload", "systemctl start paws.service"])
            (home / "pglite").mkdir(parents=True)
            (home / "pglite/data").write_text("database")
            calls = run("pre", "2")
            self.assertIn("systemctl stop paws.service", calls)
            self.assertNotIn("systemctl start paws.service", calls)
            backups = list((home / "backups").iterdir())
            self.assertEqual(len(backups), 1)
            self.assertTrue(backups[0].name.startswith("pglite-1.0.0-"))
            self.assertEqual((backups[0] / "data").read_text(), "database")
            for _ in range(3):
                run("pre", "2")
            self.assertEqual(len(list((home / "backups").iterdir())), 3)
            self.assertNotIn("systemctl enable paws.service", run("post", "2"))
            self.assertEqual(run("preun", "1"), [])
            self.assertEqual(run("postun", "1"), ["systemctl daemon-reload", "systemctl try-restart paws.service"])
            self.assertEqual(config.read_text(), "CUSTOM=preserved\n")
            config.write_text("PAWS_DATABASE_URL=postgres://localhost/paws\n")
            before = set((home / "backups").iterdir())
            run("pre", "2")
            self.assertEqual(set((home / "backups").iterdir()), before)
            cp = commands / "cp"
            cp.write_text("#!/bin/sh\nexit 28\n")
            cp.chmod(0o755)
            config.write_text("PAWS_DATABASE_URL=\n")
            log.write_text("")
            with self.assertRaises(subprocess.CalledProcessError) as failure:
                subprocess.run(["sh", str(root / "pre"), "2"], env=environment, check=True)
            self.assertEqual(failure.exception.returncode, 28)
            self.assertEqual([line for line in log.read_text().splitlines() if line.startswith("systemctl")], ["systemctl stop paws.service", "systemctl start paws.service"])
            self.assertEqual(set((home / "backups").iterdir()), before)
            cp.unlink()
            self.assertEqual(run("preun", "0"), ["systemctl disable --now paws.service"])
            self.assertEqual(run("postun", "0"), ["systemctl daemon-reload"])
            # Why: Without a running systemd, as in a container image build, the unit is enabled but never started.
            (root / "run/systemd/system").rmdir()
            self.assertEqual(run("post", "1")[-1], "systemctl enable paws.service")
            self.assertNotIn("systemctl daemon-reload", run("post", "1"))
            self.assertEqual(run("posttrans", "0"), [])
            self.assertNotIn("systemctl stop paws.service", run("pre", "2"))
            self.assertEqual(run("preun", "0"), ["systemctl disable paws.service"])
            self.assertEqual(run("postun", "1"), [])


class UserNamespaces(unittest.TestCase):
    def test_configuration(self):
        for value in ("1", "0", None):
            with self.subTest(value=value), tempfile.TemporaryDirectory() as temporary:
                root = pathlib.Path(temporary)
                path = root / "proc/sys/kernel/apparmor_restrict_unprivileged_userns"
                path.parent.mkdir(parents=True)
                if value is not None:
                    path.write_text(value)
                deb = load("deb-control")
                calls = []
                config = root / "etc/sysctl.d/60-paws-runner-userns.conf"
                with mock.patch.object(deb.installer, "write_atomic", lambda path, content, mode: (path.parent.mkdir(parents=True, exist_ok=True), path.write_bytes(content))), contextlib.redirect_stderr(io.StringIO()) as output:
                    deb.configure_user_namespaces(root, calls.append)
                self.assertEqual(config.exists(), value == "1")
                if value == "1":
                    self.assertEqual(config.read_text(), "kernel.apparmor_restrict_unprivileged_userns = 0\n")
                    self.assertIn("wrote and loaded", output.getvalue())
                    self.assertEqual(calls, [["/usr/sbin/sysctl", "--load", str(config)]])
                else:
                    self.assertEqual(calls, [])

    def test_load_failure_warns(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            path = root / "proc/sys/kernel/apparmor_restrict_unprivileged_userns"
            path.parent.mkdir(parents=True)
            path.write_text("1")
            deb = load("deb-control")
            with mock.patch.object(deb.installer, "write_atomic"), contextlib.redirect_stderr(io.StringIO()) as output:
                deb.configure_user_namespaces(root, mock.Mock(side_effect=ValueError("denied")))
            self.assertIn("Warning:", output.getvalue())
            self.assertIn("kernel.apparmor_restrict_unprivileged_userns = 0", output.getvalue())


class RuntimeProfile(unittest.TestCase):
    def write(self, root):
        deb = load("deb-control")
        def write_atomic(path, content, mode):
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary = path.with_name(".paws-test")
            temporary.write_bytes(content)
            temporary.chmod(mode)
            os.replace(temporary, path)
        with mock.patch.object(deb.installer, "write_atomic", write_atomic):
            deb.configure_runtime_path(root)
        return root / "etc/profile.d/paws-runtime.sh"

    def login_path(self, script, runtime):
        profile = script.parent.parent / "profile"
        profile.write_text(f'PATH="/usr/local/bin:/usr/bin:/bin"\nexport PATH\n. {shlex.quote(str(script))}\n')
        env = {"PATH": "/x/bin:/usr/bin:/bin", "LANG": "C"}
        if runtime is not None:
            env["PAWS_RUNTIME_PATH"] = runtime
        result = subprocess.run(["/bin/bash", "--noprofile", "--norc", "-c", f'. {shlex.quote(str(profile))}; printf %s "$PATH"'], env=env, capture_output=True, text=True, timeout=30, check=True)
        return result.stdout

    def test_profile_script(self):
        with tempfile.TemporaryDirectory() as temporary:
            script = self.write(pathlib.Path(temporary))
            self.assertEqual(stat.S_IMODE(script.stat().st_mode), 0o644)
            content = script.read_bytes()
            self.write(pathlib.Path(temporary))
            self.assertEqual(script.read_bytes(), content)
            self.assertEqual(stat.S_IMODE(script.stat().st_mode), 0o644)
            self.assertEqual(self.login_path(script, "/opt/mise/bun/bin:/opt/mise/node/bin"), "/opt/mise/bun/bin:/opt/mise/node/bin:/usr/local/bin:/usr/bin:/bin")
            for runtime in (None, "", "relative/bin", "/opt/bun/bin:relative", "/opt/bun/bin::/opt/node/bin", "/opt/bun/bin:"):
                with self.subTest(runtime=runtime):
                    self.assertEqual(self.login_path(script, runtime), "/usr/local/bin:/usr/bin:/bin")

    def test_write_failure_warns(self):
        deb = load("deb-control")
        with mock.patch.object(deb.installer, "write_atomic", mock.Mock(side_effect=ValueError("not root"))), contextlib.redirect_stderr(io.StringIO()) as output:
            deb.configure_runtime_path(pathlib.Path("/nonexistent"))
        self.assertIn("Warning: Could not write /nonexistent/etc/profile.d/paws-runtime.sh: not root", output.getvalue())


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0], *sys.argv[2:]], verbosity=2)
