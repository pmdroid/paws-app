import argparse
import contextlib
import datetime
import fcntl
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import platform
import pwd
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
from unittest import mock
from types import SimpleNamespace


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
DEVELOPMENT = ("typescript", "oxlint", "@types/bun")


AGENT_MANIFEST = pathlib.Path(sys.argv[1]).with_name("agents.json")


def agent_pins(content):
    return {entry["package"]: entry["version"] for entry in json.loads(content)["agents"].values()}


def synthetic_source(source, agents=None):
    for name in release.REQUIRED:
        path = source / name.removeprefix("app/")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"synthetic package file")
    agents = agents if agents is not None else AGENT_MANIFEST.read_bytes()
    (source / "deploy/linux/agents.json").write_bytes(agents)
    (source / "mise.toml").write_bytes(AGENT_MANIFEST.parents[2].joinpath("mise.toml").read_bytes())
    for name in ("adapter", "media"):
        (source / "node_modules" / name).mkdir(parents=True, exist_ok=True)
        (source / "node_modules" / name / "package.json").write_text(json.dumps({"name": name, "version": "1.0.0"}))
    manifest = {"dependencies": {"adapter": "1.0.0", "media": "1.0.0", **agent_pins(agents)}, "devDependencies": {name: "1.0.0" for name in DEVELOPMENT}}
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

    def test_active_execution_refusal_preserves_running_broker(self):
        specification = importlib.util.spec_from_file_location("installer", pathlib.Path(sys.argv[1]).with_name("install.py"))
        installer = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(installer)
        calls = []
        def systemctl(arguments):
            calls.append(arguments)
            if arguments[1] == "list-unit-files":
                return b"paws-runner.service enabled\npaws-runner-broker.socket enabled\npaws-runner-broker.service enabled\n"
            if arguments[1] == "list-units":
                return b"paws-check-witness@01K00000000000000000000000.service loaded active running\n"
            return b""
        installer.release.command = systemctl
        with self.assertRaises(ValueError):
            installer.stop_for_install()
        self.assertFalse(any(arguments[1] == "stop" for arguments in calls))

    def test_extracted_directories_remain_searchable_under_private_umask(self):
        specification = importlib.util.spec_from_file_location("installer", pathlib.Path(sys.argv[1]).with_name("install.py"))
        installer = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(installer)
        destination = self.root / "extracted"
        destination.mkdir()
        previous = os.umask(0o077)
        try:
            installer.extract_verified(self.artifact, destination)
        finally:
            os.umask(previous)
        for directory in (destination / "app", destination / "app/src", destination / "app/node_modules", destination / "app/node_modules/.bin", destination / "deploy/linux", destination / "bin"):
            self.assertEqual(directory.stat().st_mode & 0o7777, 0o755)

    def test_fresh_install_does_not_request_absent_unit_names(self):
        specification = importlib.util.spec_from_file_location("installer", pathlib.Path(sys.argv[1]).with_name("install.py"))
        installer = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(installer)
        calls = []
        def systemctl(arguments):
            calls.append(arguments)
            if arguments[1] == "list-unit-files" and len(arguments) > 4:
                raise ValueError("Required command failed: /usr/bin/systemctl")
            return b""
        installer.release.command = systemctl
        installer.stop_for_install()
        self.assertEqual([arguments[1] for arguments in calls], ["list-units", "list-unit-files", "list-units"])

    def test_update_stops_only_installed_exact_unit_names(self):
        specification = importlib.util.spec_from_file_location("installer", pathlib.Path(sys.argv[1]).with_name("install.py"))
        installer = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(installer)
        calls = []
        def systemctl(arguments):
            calls.append(arguments)
            if arguments[1] == "list-unit-files":
                return b"unrelated.service enabled\npaws-runner.service disabled\npaws-runner-broker.socket enabled\npaws-runner-broker.service.backup enabled\n"
            return b""
        installer.release.command = systemctl
        installer.stop_for_install()
        self.assertEqual([arguments for arguments in calls if arguments[1] == "stop"], [["/usr/bin/systemctl", "stop", "--", "paws-runner.service", "paws-runner-broker.socket"]])
        self.assertEqual(calls[-1][1], "list-units")

    def test_unit_enumeration_failure_does_not_stop_services(self):
        specification = importlib.util.spec_from_file_location("installer", pathlib.Path(sys.argv[1]).with_name("install.py"))
        installer = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(installer)
        calls = []
        def systemctl(arguments):
            calls.append(arguments)
            if arguments[1] == "list-unit-files":
                raise ValueError("Required command failed: /usr/bin/systemctl")
            return b""
        installer.release.command = systemctl
        with self.assertRaisesRegex(ValueError, "Required command failed"):
            installer.stop_for_install()
        self.assertFalse(any(arguments[1] == "stop" for arguments in calls))

    def test_packaged_launcher_targets_are_validated_and_archived(self):
        specification = importlib.util.spec_from_file_location("packager", pathlib.Path(sys.argv[1]).with_name("package.py"))
        packager = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(packager)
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
                            self.assertIn("exec /opt/paws-runner/bin/bun --no-env-file '/opt/paws-runner/current/node_modules/" + target, adapter)
                            self.assertNotIn("/usr/bin/node", adapter)
                        self.assertFalse(any(name.startswith("app/node_modules/.bin/") and name.rsplit("/", 1)[1] in release.PROVIDER_EXECUTABLES for name in members))
                    else:
                        with self.assertRaises(ValueError):
                            packager.pack(arguments)

    def test_dependency_files_with_unsafe_names_are_left_out(self):
        specification = importlib.util.spec_from_file_location("packager", pathlib.Path(sys.argv[1]).with_name("package.py"))
        packager = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(packager)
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
        specification = importlib.util.spec_from_file_location("packager", pathlib.Path(sys.argv[1]).with_name("package.py"))
        packager = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(packager)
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
        specification = importlib.util.spec_from_file_location("packager", pathlib.Path(sys.argv[1]).with_name("package.py"))
        packager = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(packager)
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

    def test_packaging_refuses_agent_pins_that_differ_from_package_json(self):
        specification = importlib.util.spec_from_file_location("packager", pathlib.Path(sys.argv[1]).with_name("package.py"))
        packager = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(packager)
        source = self.root / "source-agent-pins"
        synthetic_source(source)
        manifest = json.loads((source / "package.json").read_text())
        manifest["dependencies"]["@agentclientprotocol/codex-acp"] = "9.9.9"
        (source / "package.json").write_text(json.dumps(manifest))
        runtime = self.root / "bun-agent-pins"
        runtime.write_bytes(b"synthetic Bun runtime")
        arguments = argparse.Namespace(source=source, bun=runtime, version="1.2.3", platform={"x86_64":"linux-x64","aarch64":"linux-arm64"}[platform.machine()], output=self.root / "package-agent-pins", mise=None, gh=None)
        with mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(stdout=b"1.4.4\n")), mock.patch.object(packager, "install_production", return_value=source / "node_modules"):
            with self.assertRaisesRegex(ValueError, "agent-manifest.py"):
                packager.pack(arguments)

    def test_archive_that_ships_a_coding_agent_is_rejected(self):
        for extra in ("app/node_modules/@openai/codex/bin/codex.js", "app/node_modules/@opencode/cli/package.json", "app/node_modules/.bin/claude-agent-acp"):
            with self.subTest(extra=extra):
                with tarfile.open(self.artifact, "w") as archive:
                    for name in release.REQUIRED | {extra}:
                        member = tarfile.TarInfo(name)
                        member.mode = 0o755
                        archive.addfile(member, io.BytesIO())
                with self.assertRaisesRegex(ValueError, "agents.json"):
                    release.inspect_archive(self.artifact)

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
        specification = importlib.util.spec_from_file_location("packager", pathlib.Path(sys.argv[1]).with_name("package.py"))
        packager = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(packager)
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
        self.assertEqual(release.RUNNER_LAUNCHER, b'#!/bin/sh\nexec /opt/paws-runner/bin/bun --no-env-file --config=/dev/null /opt/paws-runner/current/src/runner-cli/main.ts "$@"\n')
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
        self.assertEqual(completed.stdout.decode().splitlines(), ["--no-env-file", "--config=/dev/null", "/opt/paws-runner/current/src/runner-cli/main.ts", "runner", "worker", "--execution-id", "it's spaced"])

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
        for name, mode in (("app/src/index.ts", 0o644), ("app/src/extra.ts", 0o4777), ("app/src/extra.ts", 0o666)):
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


def load(name):
    specification = importlib.util.spec_from_file_location(name.replace("-", "_"), pathlib.Path(sys.argv[1]).with_name(name + ".py"))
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
NATIVE_AGENT = """#!/bin/sh
read -r line
printf '{"jsonrpc":"2.0","id":1,"result":{"name":"NAME","version":"VERSION","argv":["%s"],"file":"%s"}}\\n' "$*" "$0"
exec cat >/dev/null
"""


def node_agent(name, version):
    return NODE_AGENT.replace("NAME", json.dumps(name)).replace("VERSION", json.dumps(version)).encode()


def native_agent(name, version):
    return NATIVE_AGENT.replace("NAME", name).replace("VERSION", version).encode()


def fake_packages(version, marker):
    """Stand-ins for every package the three agents install, with the files the launchers and installer expect."""
    vendor = f"vendor/{TRIPLE}-unknown-linux-musl"
    return {
        "@agentclientprotocol/claude-agent-acp": ({"bin": {"claude-agent-acp": "dist/index.js"}, "dependencies": {f"@anthropic-ai/claude-agent-sdk-linux-{ARCH}": version, f"@anthropic-ai/claude-agent-sdk-linux-{ARCH}-musl": version}}, {"dist/index.js": (node_agent("claude-agent-acp", version), 0o755)}),
        f"@anthropic-ai/claude-agent-sdk-linux-{ARCH}": ({}, {"claude": (native_agent("claude", version), 0o755)}),
        f"@anthropic-ai/claude-agent-sdk-linux-{ARCH}-musl": ({}, {"claude": (native_agent("claude-musl", version), 0o755)}),
        "@agentclientprotocol/codex-acp": ({"bin": {"codex-acp": "dist/index.js"}, "dependencies": {"@openai/codex": version, f"@openai/codex-linux-{ARCH}": version}}, {"dist/index.js": (node_agent("codex-acp", version), 0o755)}),
        "@openai/codex": ({"bin": {"codex": "bin/codex.js"}}, {"bin/codex.js": (node_agent("codex", version), 0o755)}),
        f"@openai/codex-linux-{ARCH}": ({}, {f"{vendor}/bin/codex": (native_agent("codex-native", version), 0o755), f"{vendor}/bin/codex-code-mode-host": (b"#!/bin/sh\n", 0o755), f"{vendor}/codex-resources/voice/bin/codex-voice-host": (b"#!/bin/sh\n", 0o755), f"{vendor}/codex-resources/bwrap": (b"#!/bin/sh\n", 0o755)}),
        "@opencode/cli": ({"scripts":{"postinstall": f"touch {marker}"}, "optionalDependencies": {f"@opencode/cli-linux-{ARCH}{'-baseline' if ARCH == 'x64' else ''}": version}}, {}),
        f"@opencode/cli-linux-{ARCH}{'-baseline' if ARCH == 'x64' else ''}": ({}, {"bin/opencode": (native_agent("opencode", version), 0o755)}),
    }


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

    def publish(self, name, version, metadata, files):
        content = tarball(name, version, metadata, files)
        path = f"{name}/-/{name.split('/')[-1]}-{version}.tgz"
        self.served[path] = content
        packument = self.packuments.setdefault(name, {"name": name, "dist-tags": {}, "versions": {}})
        packument["versions"][version] = {"name": name, "version": version, **metadata, "dist": {"tarball": self.url + path, "integrity": integrity(content)}}
        packument["dist-tags"]["latest"] = version
        return path

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class AgentPinMaintenance(unittest.TestCase):
    now = datetime.datetime(2026, 12, 9, tzinfo=datetime.timezone.utc)
    cutoff = now - datetime.timedelta(hours=48)

    def metadata(self, ages):
        return {
            "time": {version: (self.now - age).isoformat() for version, age in ages.items()},
            "versions": {version: {"dist": {"integrity": "sha512-test"}} for version in ages},
        }

    def test_selects_greatest_stable_version_past_the_age_cutoff(self):
        metadata = self.metadata({
            "2.0.0": datetime.timedelta(hours=47),
            "1.10.0": datetime.timedelta(hours=49),
            "1.9.0": datetime.timedelta(hours=48),
            "3.0.0-rc.1": datetime.timedelta(days=30),
        })
        self.assertEqual(release.newest_stable_version(metadata, self.cutoff), "1.10.0")
        self.assertEqual(release.newest_stable_version(self.metadata({"1.0.0": datetime.timedelta(hours=48)}), self.cutoff), "1.0.0")

    def test_current_pins_leave_the_checkout_untouched(self):
        script = load("agent-pins")
        packages = list(release.AGENT_PACKAGES.values())
        metadata = self.metadata({"1.0.0": datetime.timedelta(days=3)})
        with tempfile.TemporaryDirectory() as directory:
            source = pathlib.Path(directory)
            content = json.dumps({"dependencies": dict.fromkeys(packages, "1.0.0")})
            (source / "package.json").write_text(content)
            fetch = mock.Mock(return_value=metadata)
            self.assertEqual(script.refresh(source, "/missing-bun", {}, self.cutoff, fetch), "")
            self.assertEqual({path.name: path.read_text() for path in source.iterdir()}, {"package.json": content})
            self.assertEqual(fetch.call_args_list, [mock.call(package) for package in packages])

    def test_stale_warning_compares_publication_dates(self):
        for days, expected in ((13, False), (14, False), (15, True)):
            with self.subTest(days=days):
                metadata = self.metadata({
                    "1.0.0": datetime.timedelta(days=days + 3),
                    "1.1.0": datetime.timedelta(days=3),
                })
                self.assertEqual(release.stale_agent_pin("1.0.0", "1.1.0", metadata), expected)

    def test_refresh_records_a_hold_while_bumping_other_pins(self):
        script = load("agent-pins")
        packages = release.AGENT_PACKAGES
        metadata = self.metadata({"1.1.0": datetime.timedelta(days=3)})
        with tempfile.TemporaryDirectory() as directory:
            source = pathlib.Path(directory)
            path = source / "package.json"
            path.write_text(json.dumps({"dependencies": dict.fromkeys(packages.values(), "1.0.0")}))
            with mock.patch.object(script.subprocess, "run") as run:
                body = script.refresh(source, "/bun", {"codex": "Adapter check failed"}, self.cutoff, lambda _: metadata)
            self.assertEqual(json.loads(path.read_text())["dependencies"], {
                name: "1.0.0" if agent == "codex" else "1.1.0" for agent, name in packages.items()
            })
            self.assertIn("Held at 1.0.0: Adapter check failed", body)
            self.assertEqual(run.call_args_list[0], mock.call(["/bun", "install"], cwd=source, check=True))


@unittest.skipIf(BUN is None, "the pinned Bun is required to install agents")
class AgentInstallation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix="paws-agent-test-")
        cls.root = pathlib.Path(cls.temporary.name)
        cls.marker = cls.root / "install-script-ran"
        cls.registry = FakeRegistry()
        cls.paths = {}
        for version in ("1.0.0", "2.0.0"):
            for name, (metadata, files) in fake_packages(version, cls.marker).items():
                cls.paths[(name, version)] = cls.registry.publish(name, version, metadata, files)
        generator = load("agent-manifest")
        cls.manifests = {}
        for version in ("1.0.0", "2.0.0"):
            agents = {}
            for agent in release.AGENT_PACKAGES:
                workspace = cls.root / f"lock-{agent}-{version}"
                workspace.mkdir()
                agents[agent] = generator.agent_entry(BUN, agent, version, workspace, registry=cls.registry.url)
            cls.manifests[version] = json.dumps({"format": 1, "agents": agents}, indent=2)
        cls.original = dict(cls.registry.served)

    @classmethod
    def tearDownClass(cls):
        cls.registry.close()
        cls.temporary.cleanup()

    def setUp(self):
        self.registry.served = dict(self.original)
        self.marker.unlink(missing_ok=True)
        self.installer = load("install")
        self.work = pathlib.Path(tempfile.mkdtemp(prefix="case-", dir=self.root))
        self.base = self.work / "opt"
        (self.base / "bin").mkdir(parents=True)
        (self.base / "bin/bun").symlink_to(BUN)
        self.installer.root_directory = lambda path, mode=0o755: path.mkdir(parents=True, exist_ok=True)
        self.installer.STATE = self.work / "state"
        self.installer.STATE.mkdir(mode=0o700)

    def manifest(self, version):
        return release.parse_agent_manifest(self.manifests[version])

    def install(self, version):
        return self.installer.install_agents(self.manifest(version), BUN, self.base, self.registry.url)

    def current(self, agent):
        return os.readlink(self.base / "agents" / agent / "current")

    def session(self, launcher, *arguments):
        """Start a launcher and wait until the fake agent answers, so its version folder is held."""
        process = subprocess.Popen([str(self.base / "bin" / launcher), *arguments], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin", "HOME": str(self.work)})
        process.stdin.write(b'{"jsonrpc":"2.0","id":1,"method":"initialize"}\n')
        process.stdin.flush()
        answer = json.loads(process.stdout.readline() or b"null")
        def cleanup():
            if process.poll() is None:
                process.kill()
                process.wait()
            for stream in (process.stdin, process.stdout, process.stderr):
                stream.close()
        self.addCleanup(cleanup)
        return process, answer

    def finish(self, process):
        process.stdin.close()
        self.assertEqual(process.wait(timeout=10), 0, process.stderr.read().decode())

    def test_package_install_then_agents_install_and_each_launcher_runs_a_fake_task(self):
        packager = load("package")
        source = self.work / "source"
        synthetic_source(source, self.manifests["1.0.0"].encode())
        output = self.work / "package"
        arguments = argparse.Namespace(source=source, bun=pathlib.Path(BUN), version="1.2.3", platform={"x86_64": "linux-x64", "aarch64": "linux-arm64"}[platform.machine()], output=output, mise=None, gh=None)
        if subprocess.run([BUN, "--version"], capture_output=True, check=True).stdout.decode().strip() != release.BUN_VERSION:
            self.skipTest("the pinned Bun version is required")
        with mock.patch.object(packager, "install_production", return_value=source / "node_modules"), mock.patch.object(packager.release, "download_mise", return_value=b"\x7fELFsynthetic-mise"), mock.patch.object(packager.release, "download_gh", return_value=b"\x7fELFsynthetic-gh"), mock.patch.object(packager.release, "download_rulecheck", return_value={"rulecheck": b"\x7fELFsynthetic-rulecheck", "rulecheck-evaluator": b"\x7fELFsynthetic-evaluator"}):
            packager.pack(arguments)
        unpacked = self.work / "unpacked"
        unpacked.mkdir()
        self.installer.extract_verified(output / "artifact.tar", unpacked)
        self.assertEqual((unpacked / "deploy/linux/agents.json").read_text(), self.manifests["1.0.0"])
        self.assertFalse((unpacked / "app/node_modules/@agentclientprotocol/claude-agent-acp").exists())
        lock = self.work / "agents.lock"
        with mock.patch.object(self.installer, "lock_agents", lambda: os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)):
            manifest = self.installer.prepare_agents(output / "artifact.tar", self.base, self.registry.url)
            statuses = self.installer.finish_agents(manifest, self.base)
        self.assertEqual(statuses, {agent: {"version": "1.0.0", "status": "installed"} for agent in release.AGENT_PACKAGES})
        expected = {"claude-agent-acp": "claude-agent-acp", "claude": "claude", "codex-acp": "codex-acp", "codex": "codex", "opencode": "opencode"}
        for launcher, (agent, target, _) in release.PROVIDER_EXECUTABLES.items():
            with self.subTest(launcher=launcher):
                folder = self.base / "agents" / agent / "1.0.0"
                process, answer = self.session(launcher, "task", "it's spaced")
                self.assertEqual(answer["result"]["name"], expected[launcher])
                self.assertEqual(answer["result"]["version"], "1.0.0")
                self.assertEqual(answer["result"]["argv"], ["task", "it's spaced"] if release.PROVIDER_EXECUTABLES[launcher][2] else ["task it's spaced"])
                self.assertEqual(pathlib.Path(answer["result"]["file"]).resolve(), (folder / target).resolve())
                self.assertTrue(self.installer.held(folder))
                self.finish(process)
                self.assertFalse(self.installer.held(folder))
        codex = self.base / "agents/codex/1.0.0" / release.CODEX_VENDOR
        self.assertFalse((codex / "codex-resources/voice").exists())
        self.assertTrue((codex / "bin/codex-code-mode-host").is_file())
        self.assertTrue((codex / "codex-resources/bwrap").is_file())
        sdk = self.base / "agents/claude/1.0.0/node_modules/@anthropic-ai"
        self.assertEqual(sorted(path.name for path in sdk.iterdir()), [f"claude-agent-sdk-linux-{ARCH}"])

    def test_a_tarball_whose_integrity_does_not_match_is_refused_and_the_previous_version_stays(self):
        self.install("1.0.0")
        self.installer.activate_agents(self.manifest("1.0.0"), self.base)
        path = self.paths[(f"@openai/codex-linux-{ARCH}", "2.0.0")]
        metadata, files = fake_packages("2.0.0", self.marker)[f"@openai/codex-linux-{ARCH}"]
        self.registry.served[path] = tarball(f"@openai/codex-linux-{ARCH}", "2.0.0", metadata, {**files, "extra": (b"tampered", 0o644)})
        with self.assertRaisesRegex(self.installer.AgentInstallError, r"Coding agent codex 2\.0\.0 was not installed: .*[Ii]ntegrity") as raised:
            self.install("2.0.0")
        self.assertEqual(raised.exception.agent, "codex")
        self.assertIn(path, self.registry.requests)
        self.assertFalse((self.base / "agents/codex/2.0.0").exists())
        self.assertEqual(sorted(path.name for path in (self.base / "agents/codex").iterdir()), ["1.0.0", "current"])
        for agent in release.AGENT_PACKAGES:
            self.assertEqual(self.current(agent), "1.0.0")
        process, answer = self.session("codex-acp")
        self.assertEqual(answer["result"]["version"], "1.0.0")
        self.finish(process)

    def test_a_manifest_whose_lockfile_and_pins_differ_is_refused_before_bun_runs(self):
        changes = (
            lambda manifest: manifest["agents"]["codex"]["packages"][0].update(integrity="sha512-" + "A" * 86 + "=="),
            lambda manifest: manifest["agents"]["codex"]["lockfile"]["packages"]["@openai/codex"].__setitem__(1, self.registry.url + "elsewhere.tgz"),
            lambda manifest: manifest["agents"]["codex"]["packages"].pop(),
            lambda manifest: manifest["agents"]["opencode"]["lockfile"].__setitem__("trustedDependencies", ["@opencode/cli"]),
            lambda manifest: manifest["agents"]["claude"].__setitem__("version", "2.0.0"),
            lambda manifest: manifest["agents"].pop("opencode"),
        )
        for index, change in enumerate(changes):
            with self.subTest(index=index):
                manifest = json.loads(self.manifests["1.0.0"])
                change(manifest)
                with self.assertRaises(ValueError):
                    release.parse_agent_manifest(json.dumps(manifest))

    def test_install_scripts_do_not_run(self):
        control = self.work / "control"
        control.mkdir()
        (control / "package.json").write_text(json.dumps({**release.agent_package_json("opencode", "1.0.0"), "trustedDependencies": ["@opencode/cli"]}))
        subprocess.run([BUN, "install"], cwd=control, env={**release.COMMAND_ENV, "HOME": str(self.work), "BUN_INSTALL_CACHE_DIR": str(self.work / "control-cache"), "BUN_CONFIG_REGISTRY": self.registry.url}, capture_output=True, check=True, timeout=60)
        self.assertTrue(self.marker.exists(), "the fake package's postinstall runs when scripts are allowed")
        self.marker.unlink()
        calls = []
        run = subprocess.run
        def recording(arguments, **options):
            calls.append(arguments)
            return run(arguments, **options)
        with mock.patch.object(self.installer.subprocess, "run", side_effect=recording):
            self.install("1.0.0")
        self.assertFalse(self.marker.exists())
        self.assertTrue(all("--ignore-scripts" in arguments and "--frozen-lockfile" in arguments for arguments in calls))
        self.assertEqual(len(calls), len(release.AGENT_PACKAGES))

    def test_a_second_version_installs_beside_the_first_and_current_waits_for_sessions_on_the_old_one(self):
        self.install("1.0.0")
        self.assertEqual(self.installer.activate_agents(self.manifest("1.0.0"), self.base)["claude"]["status"], "installed")
        first = self.base / "agents/claude/1.0.0"
        snapshot = {path: path.read_bytes() for path in first.rglob("*") if path.is_file() and not path.is_symlink()}
        process, answer = self.session("claude-agent-acp")
        self.assertEqual(answer["result"]["version"], "1.0.0")
        self.install("2.0.0")
        self.assertEqual(sorted(path.name for path in (self.base / "agents/claude").iterdir()), ["1.0.0", "2.0.0", "current"])
        statuses = self.installer.activate_agents(self.manifest("2.0.0"), self.base)
        self.assertEqual(statuses["claude"], {"version": "2.0.0", "status": "waiting"})
        self.assertEqual(self.current("claude"), "1.0.0")
        self.assertEqual({agent: statuses[agent]["status"] for agent in ("codex", "opencode")}, {"codex": "installed", "opencode": "installed"})
        self.assertEqual(self.current("codex"), "2.0.0")
        self.finish(process)
        self.assertEqual(self.installer.activate_agents(self.manifest("2.0.0"), self.base)["claude"]["status"], "installed")
        self.assertEqual(self.current("claude"), "2.0.0")
        self.assertEqual({path: path.read_bytes() for path in first.rglob("*") if path.is_file() and not path.is_symlink()}, snapshot)
        inode = first.stat().st_ino
        self.installer.install_agent_version("claude", self.manifest("1.0.0")["agents"]["claude"], BUN, self.base, self.registry.url)
        self.assertEqual(first.stat().st_ino, inode)
        process, answer = self.session("claude-agent-acp")
        self.assertEqual(answer["result"]["version"], "2.0.0")
        self.finish(process)


    def test_a_release_whose_pin_is_older_keeps_the_newer_current_version(self):
        self.install("1.0.0")
        self.install("2.0.0")
        self.installer.activate_agents(self.manifest("2.0.0"), self.base)
        statuses = self.installer.activate_agents(self.manifest("1.0.0"), self.base)
        self.assertEqual(statuses["claude"], {"version": "2.0.0", "status": "kept"})
        for agent in ("claude", "codex", "opencode"):
            self.assertEqual(self.current(agent), "2.0.0")

    def test_newer_compares_exact_versions(self):
        self.assertTrue(self.installer.newer("0.99.1", "0.88.0"))
        self.assertTrue(self.installer.newer("2.10.0", "2.9.9"))
        self.assertFalse(self.installer.newer("2.1.1", "2.5.0"))
        self.assertFalse(self.installer.newer("1.0.0-rc.1", "1.0.0"))
        self.assertFalse(self.installer.newer("1.0.0", "1.0.0"))

    def published_integrity(self, agent, version):
        return self.registry.packuments[release.AGENT_PACKAGES[agent]]["versions"][version]["dist"]["integrity"]

    def request(self, agent, version, request_id, integrity=True, native=None, packages=None):
        """A request as Paws sends it: the catalog's integrity for the agent and for its native build package.

        Paws never sends an empty package list. Where these fake packages have no separate native build,
        the agent package itself stands in as the one checked pin.
        """
        name = release.AGENT_NATIVE_PACKAGE[agent]
        if packages is None:
            published = self.registry.packuments.get(name, {}).get("versions", {}).get(native)
            packages = [{"name": name, "version": native, "integrity": published["dist"]["integrity"] if published else "sha512-" + "Q" * 86 + "=="}] if native is not None and name != release.AGENT_PACKAGES[agent] else [self.agent_pin(agent, version)]
        return {"id": request_id, "agent": agent, "version": version, "integrity": self.published_integrity(agent, version) if integrity is True else integrity, "nativeVersion": native, "packages": packages}

    def agent_pin(self, agent, version):
        return {"name": release.AGENT_PACKAGES[agent], "version": version, "integrity": self.published_integrity(agent, version)}

    def process(self, requests, sleep=None):
        """Run `install.py agent-requests` against this case's folders, as paws-runner-agents.service does."""
        path = self.work / "agent-requests.json"
        path.write_text(json.dumps({"format": 1, "requests": requests}))
        lock = self.work / "agents.lock"
        with mock.patch.object(self.installer, "lock_agents", lambda: os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)):
            return self.installer.process_agent_requests(BUN, self.base, self.registry.url, path, self.work / "status/status.json", sleep or (lambda _: self.fail("nothing should wait")))

    def installed_one(self):
        self.install("1.0.0")
        self.installer.activate_agents(self.manifest("1.0.0"), self.base)

    def test_an_update_request_installs_the_version_paws_sent_and_reports_it(self):
        self.installed_one()
        status = self.process([self.request("codex", "2.0.0", "update-1", native="2.0.0")])
        self.assertEqual(self.current("codex"), "2.0.0")
        self.assertEqual(self.current("claude"), "1.0.0")
        self.assertEqual(status["agents"]["codex"], {"current": "2.0.0", "request": {"id": "update-1", "version": "2.0.0", "status": "installed"}})
        self.assertEqual(json.loads((self.work / "status/status.json").read_text()), status)
        process, answer = self.session("codex-acp")
        self.assertEqual(answer["result"]["version"], "2.0.0")
        self.finish(process)
        self.registry.requests.clear()
        self.process([self.request("codex", "2.0.0", "update-1", native="2.0.0")])
        self.assertEqual(self.registry.requests, [])

    def test_a_version_or_integrity_paws_did_not_send_is_refused(self):
        self.installed_one()
        other = self.published_integrity("codex", "1.0.0")
        status = self.process([
            self.request("codex", "2.0.0", "wrong-integrity", integrity=other),
            self.request("claude", "2.0.0", "wrong-native", native="9.9.9"),
        ])
        self.assertEqual(status["agents"]["codex"]["request"]["status"], "failed")
        self.assertIn("is not the one Paws sent", status["agents"]["codex"]["request"]["error"])
        self.assertEqual(status["agents"]["claude"]["request"]["status"], "failed")
        self.assertFalse((self.base / "agents/codex/2.0.0").exists())
        self.assertEqual(self.current("codex"), "1.0.0")
        self.assertEqual(self.current("claude"), "1.0.0")
        for content in ('{"format": 1, "requests": [{"id": "x", "agent": "left-pad", "version": "1.0.0", "integrity": null, "nativeVersion": null, "packages": []}]}', '{"format": 1, "requests": [{"id": "x", "agent": "codex", "version": "../1", "integrity": null, "nativeVersion": null, "packages": []}]}', '{"format": 1, "requests": [{"id": "x", "agent": "codex", "version": "2.0.0", "integrity": "sha1-abc", "nativeVersion": null, "packages": []}]}'):
            with self.subTest(content=content), self.assertRaises(ValueError):
                release.parse_agent_requests(content)
        # Invariant: Every request carries the agent package's sha512 and at least one checked package.
        for request in ({**self.request("opencode", "2.0.0", "x"), "integrity": None}, {**self.request("opencode", "2.0.0", "x"), "packages": []}):
            content = json.dumps({"format": 1, "requests": [request]})
            with self.subTest(content=content), self.assertRaises(ValueError):
                release.parse_agent_requests(content)

    def test_a_ranged_native_dependency_resolves_the_version_the_catalog_checked(self):
        """codex-acp 3.0.0 accepts any @openai/codex ^2.0.0; npm also has 2.1.0, still inside its 48 hours."""
        vendor_packages = fake_packages("2.1.0", self.marker)
        metadata, files = vendor_packages["@openai/codex"]
        self.registry.publish("@openai/codex", "2.1.0", metadata, files)
        adapter_metadata, adapter_files = fake_packages("3.0.0", self.marker)["@agentclientprotocol/codex-acp"]
        adapter_metadata = {**adapter_metadata, "dependencies": {"@openai/codex": "^2.0.0", f"@openai/codex-linux-{ARCH}": "2.0.0"}}
        self.registry.publish("@agentclientprotocol/codex-acp", "3.0.0", adapter_metadata, adapter_files)
        self.addCleanup(lambda: [self.registry.packuments[name]["versions"].pop(version, None) for name, version in (("@openai/codex", "2.1.0"), ("@agentclientprotocol/codex-acp", "3.0.0"))])
        self.installed_one()
        status = self.process([self.request("codex", "3.0.0", "ranged", native="2.0.0")])
        self.assertEqual(status["agents"]["codex"]["request"], {"id": "ranged", "version": "3.0.0", "status": "installed"})
        installed = json.loads((self.base / "agents/codex/3.0.0/node_modules/@openai/codex/package.json").read_text())
        self.assertEqual(installed["version"], "2.0.0")
        self.assertEqual(self.current("codex"), "3.0.0")

    def test_platform_builds_published_as_versions_of_the_native_package_are_accepted(self):
        """@openai/codex 0.160.1 pulls its platform builds through npm aliases such as npm:@openai/codex@0.160.1-linux-x64."""
        sums = {name: "sha512-" + letter * 86 + "==" for name, letter in (("acp", "A"), ("native", "B"), ("linux", "C"), ("darwin", "D"))}
        packages = [
            {"path": "@agentclientprotocol/codex-acp", "name": "@agentclientprotocol/codex-acp", "version": "2.2.2", "integrity": sums["acp"]},
            {"path": "@openai/codex", "name": "@openai/codex", "version": "0.160.1", "integrity": sums["native"]},
            {"path": "@openai/codex-linux-x64", "name": "@openai/codex", "version": "0.160.1-linux-x64", "integrity": sums["linux"]},
            {"path": "@openai/codex-darwin-arm64", "name": "@openai/codex", "version": "0.160.1-darwin-arm64", "integrity": sums["darwin"]},
        ]
        pins = [
            {"name": "@openai/codex", "version": "0.160.1", "integrity": sums["native"]},
            {"name": "@openai/codex", "version": "0.160.1-linux-x64", "integrity": sums["linux"]},
            {"name": "@openai/codex", "version": "0.160.1-darwin-arm64", "integrity": sums["darwin"]},
        ]
        request = {"id": "aliases", "agent": "codex", "version": "2.2.2", "integrity": sums["acp"], "nativeVersion": "0.160.1", "packages": pins}
        self.installer.verify_requested_packages(request, packages)
        unchecked = {**request, "packages": pins[:2]}
        with self.assertRaisesRegex(self.installer.AgentInstallError, "@openai/codex@0.160.1-darwin-arm64 does not carry the integrity Paws checked"):
            self.installer.verify_requested_packages(unchecked, packages)
        other = [*packages, {"path": "x/node_modules/@openai/codex", "name": "@openai/codex", "version": "0.161.0", "integrity": sums["native"]}]
        with self.assertRaisesRegex(self.installer.AgentInstallError, "not 0.160.1 as Paws checked"):
            self.installer.verify_requested_packages(request, other)

    def test_a_native_package_with_bytes_other_than_the_catalog_checked_is_refused(self):
        self.installed_one()
        wrong = [{"name": "@openai/codex", "version": "2.0.0", "integrity": self.published_integrity("codex", "1.0.0")}]
        status = self.process([self.request("codex", "2.0.0", "native-bytes", native="2.0.0", packages=wrong)])
        self.assertEqual(status["agents"]["codex"]["request"]["status"], "failed")
        self.assertIn("@openai/codex@2.0.0 does not carry the integrity Paws checked", status["agents"]["codex"]["request"]["error"])
        self.assertFalse((self.base / "agents/codex/2.0.0").exists())
        # Why: Paws must name the native package's integrity, not only its version.
        status = self.process([self.request("codex", "2.0.0", "native-missing", native="2.0.0", packages=[self.agent_pin("codex", "2.0.0")])])
        self.assertIn("Paws sent no integrity for @openai/codex@2.0.0", status["agents"]["codex"]["request"]["error"])
        self.assertEqual(self.current("codex"), "1.0.0")
        with self.assertRaises(ValueError):
            release.parse_agent_requests(json.dumps({"format": 1, "requests": [{**self.request("codex", "2.0.0", "x", native="2.0.0"), "packages": [{"name": "../x", "version": "1.0.0", "integrity": self.published_integrity("codex", "2.0.0")}]}]}))

    def test_an_installed_version_is_checked_against_the_integrity_recorded_when_it_was_installed(self):
        self.installed_one()
        self.install("2.0.0")
        self.assertTrue((self.base / "agents/codex/2.0.0" / self.installer.AGENT_PACKAGE_RECORD).is_file())
        self.registry.requests.clear()
        status = self.process([self.request("codex", "2.0.0", "wrong-installed", integrity=self.published_integrity("codex", "1.0.0"), native="2.0.0")])
        self.assertEqual(status["agents"]["codex"]["request"]["status"], "failed")
        self.assertIn("is not the one Paws sent", status["agents"]["codex"]["request"]["error"])
        self.assertEqual(self.current("codex"), "1.0.0")
        status = self.process([self.request("codex", "2.0.0", "right-installed", native="2.0.0")])
        self.assertEqual(status["agents"]["codex"]["request"]["status"], "installed")
        self.assertEqual(self.current("codex"), "2.0.0")
        self.assertEqual(self.registry.requests, [])
        # Security: A folder with no record (installed before records existed) is refused unless the installed release's agents.json names that version.
        (self.base / "agents/opencode/2.0.0" / self.installer.AGENT_PACKAGE_RECORD).unlink()
        status = self.process([self.request("opencode", "2.0.0", "no-record")])
        self.assertIn("without a record of its integrity", status["agents"]["opencode"]["request"]["error"])
        (self.base / "current/deploy/linux").mkdir(parents=True)
        (self.base / "current/deploy/linux/agents.json").write_text(self.manifests["2.0.0"])
        status = self.process([self.request("opencode", "2.0.0", "from-manifest")])
        self.assertEqual(status["agents"]["opencode"]["request"]["status"], "installed")
        self.assertEqual(self.current("opencode"), "2.0.0")

    def test_a_running_session_keeps_its_version_until_it_ends(self):
        self.installed_one()
        process, answer = self.session("claude-agent-acp")
        self.assertEqual(answer["result"]["version"], "1.0.0")
        checks = []
        def sleep(_):
            status = json.loads((self.work / "status/status.json").read_text())
            checks.append(status["agents"]["claude"]["request"])
            self.assertEqual(self.current("claude"), "1.0.0")
            if len(checks) == 2:
                self.finish(process)
        status = self.process([self.request("claude", "2.0.0", "update-2")], sleep)
        self.assertEqual(checks[0]["status"], "waiting")
        self.assertEqual(checks[0].get("sessions"), 1)
        self.assertEqual(len(checks), 2)
        self.assertEqual(status["agents"]["claude"]["request"], {"id": "update-2", "version": "2.0.0", "status": "installed"})
        self.assertEqual(self.current("claude"), "2.0.0")

    def publish_plugin(self, version, files):
        metadata = {"bin": {"acme-acp": "dist/acp.js"}, "dependencies": {"@acme/acp-helper": "^1.0.0"}}
        self.registry.publish("@acme/acp-helper", "1.0.0", {}, {"index.js": (b"module.exports = 1;\n", 0o644)})
        self.registry.publish("@acme/acp-agent", version, metadata, files)
        self.addCleanup(lambda: [self.registry.packuments.pop(name, None) for name in ("@acme/acp-agent", "@acme/acp-helper")])

    def plugin_request(self, request_id, version="1.0.0", command="dist/acp.js", integrity=None):
        """A plugin agent's request as the runner forwards it: its npm package, the file that speaks ACP, and the full package list."""
        published = self.registry.packuments["@acme/acp-agent"]["versions"][version]["dist"]["integrity"]
        helper = self.registry.packuments["@acme/acp-helper"]["versions"]["1.0.0"]["dist"]["integrity"]
        return {"id": request_id, "agent": "acme-agent", "version": version, "integrity": integrity or published, "nativeVersion": None, "packages": [{"name": "@acme/acp-agent", "version": version, "integrity": published}, {"name": "@acme/acp-helper", "version": "1.0.0", "integrity": helper}], "program": {"package": "@acme/acp-agent", "command": command}}

    def test_a_plugin_agent_installs_its_program_runs_it_over_acp_and_is_removed_when_withdrawn(self):
        self.publish_plugin("1.0.0", {"dist/acp.js": (node_agent("acme-acp", "1.0.0"), 0o644)})
        self.installed_one()
        self.registry.publish("@acme/acp-helper", "1.1.0", {}, {"index.js": (b"module.exports = 2;", 0o644)})
        status = self.process([self.request("codex", "2.0.0", "codex-update", native="2.0.0"), self.plugin_request("plugin-1")])
        start = {"adapter": hashlib.sha256(node_agent("acme-acp", "1.0.0")).hexdigest()}
        self.assertEqual(status["agents"]["acme-agent"], {"current": "1.0.0", "request": {"id": "plugin-1", "version": "1.0.0", "status": "installed", "start": start}})
        self.assertEqual(self.current("codex"), "2.0.0")
        self.assertEqual(os.readlink(self.base / "plugin-agents/acme-agent/current"), "1.0.0")
        self.assertFalse(self.marker.exists())
        process, answer = self.session("../plugin-bin/acme-agent", "--acp")
        self.assertEqual((answer["result"]["name"], answer["result"]["version"], answer["result"]["argv"]), ("acme-acp", "1.0.0", ["--acp"]))
        checks = []
        def sleep(_):
            checks.append((self.base / "plugin-agents/acme-agent").is_dir())
            self.assertFalse((self.base / "plugin-bin/acme-agent").exists())
            self.finish(process)
        status = self.process([self.request("codex", "2.0.0", "codex-update", native="2.0.0")], sleep)
        self.assertEqual(checks, [True])
        self.assertFalse((self.base / "plugin-agents/acme-agent").exists())
        self.assertNotIn("acme-agent", status["agents"])
        self.assertEqual(self.current("codex"), "2.0.0")
        self.assertEqual(self.current("claude"), "1.0.0")

    def test_a_damaged_plugin_program_is_installed_again_once_no_turn_holds_it(self):
        request = self.paired_request()
        first = self.process([request])["agents"]["codex"]["request"]
        self.assertEqual(set(first["start"]), {"adapter", "review"})
        root = self.base / "plugin-agents/codex/1.0.0"
        self.registry.requests.clear()
        self.assertEqual(self.process([request])["agents"]["codex"]["request"], first)
        self.assertEqual(self.registry.requests, [])
        launcher = self.base / "plugin-bin/codex"
        for name, damage in {
            "missing start file": lambda: (root / ".paws-program").resolve().unlink(),
            "changed review tool": lambda: (root / ".paws-review").resolve().write_text("#!changed"),
            "missing record": lambda: (root / ".paws-start.json").unlink(),
            "missing launcher": launcher.unlink,
            "deleted folder": lambda: shutil.rmtree(root),
        }.items():
            with self.subTest(name):
                damage()
                self.assertEqual(self.process([request])["agents"]["codex"]["request"], first)
                self.assertEqual(self.installer.recorded_start(root, True), first["start"])
                self.assertTrue(launcher.is_file())
                self.assertEqual([path.name for path in root.parent.glob(".install-*")], [])
        process, _ = self.session("../plugin-bin/codex")
        (root / ".paws-review").resolve().write_text("#!changed")
        def sleep(_):
            state = json.loads((self.work / "status/status.json").read_text())["agents"]["codex"]["request"]
            self.assertEqual((state["status"], state["sessions"]), ("waiting", 1))
            self.assertTrue(root.is_dir())
            self.finish(process)
        self.assertEqual(self.process([request], sleep)["agents"]["codex"]["request"], first)

    def test_interrupted_withdrawal_and_malformed_lock(self):
        self.publish_plugin("1.0.0", {"dist/acp.js": (node_agent("acme-acp", "1.0.0"), 0o644)})
        self.installed_one()
        request = self.plugin_request("plugin-1")
        parse = release.parse_lockfile
        def malformed(text):
            return {"packages": {"bad": []}, "workspaces": {}} if "acp-agent" in text else parse(text)
        with mock.patch.object(self.installer.release, "parse_lockfile", malformed):
            status = self.process([self.plugin_request("bad"), self.request("claude", "2.0.0", "next")])
        self.assertEqual(status["agents"]["acme-agent"]["request"]["status"], "failed")
        self.assertEqual(self.current("claude"), "2.0.0")
        self.process([request])
        with mock.patch.object(self.installer.shutil, "rmtree", side_effect=InterruptedError()), self.assertRaises(InterruptedError):
            self.process([])
        self.assertFalse((self.base / "plugin-bin/acme-agent").exists())
        self.process([request])
        self.assertTrue((self.base / "plugin-bin/acme-agent").exists())

    def test_a_plugin_sent_again_while_a_turn_holds_its_withdrawn_version_gets_its_launcher_back(self):
        self.publish_plugin("1.0.0", {"dist/acp.js": (node_agent("acme-acp", "1.0.0"), 0o644)})
        self.installed_one()
        self.process([self.plugin_request("plugin-1")])
        process, _ = self.session("../plugin-bin/acme-agent")
        def sleep(_):
            self.assertFalse((self.base / "plugin-bin/acme-agent").exists())
            (self.work / "agent-requests.json").write_text(json.dumps({"format": 1, "requests": [self.plugin_request("plugin-1")]}))
        status = self.process([], sleep)
        self.assertEqual(status["agents"]["acme-agent"]["request"]["status"], "installed")
        self.assertEqual(os.readlink(self.base / "plugin-agents/acme-agent/1.0.0/.paws-program"), "node_modules/@acme/acp-agent/dist/acp.js")
        self.finish(process)
        _, answer = self.session("../plugin-bin/acme-agent")
        self.assertEqual(answer["result"]["name"], "acme-acp")

    def test_a_plugin_program_with_a_wrong_checksum_a_shell_command_or_a_path_outside_its_package_is_refused(self):
        self.publish_plugin("1.0.0", {"dist/acp.js": (node_agent("acme-acp", "1.0.0"), 0o644), "bin/run.sh": (b"#!/bin/sh\necho hi\n", 0o755), "bin/plain": (b"echo hi\n", 0o755), "bin/py.js": (b"#!/usr/bin/python3 node\n", 0o755)})
        self.installed_one()
        wrong = self.published_integrity("codex", "1.0.0")
        for request, error in (
            (self.plugin_request("wrong-sum", integrity=wrong), "is not the one Paws sent"),
            (self.plugin_request("shell-script", command="bin/run.sh"), "neither a node script nor an executable"),
            (self.plugin_request("missing", command="dist/absent.js"), "is not a file inside @acme/acp-agent"),
            (self.plugin_request("no-shebang", command="bin/plain"), "neither a node script nor an executable"),
            (self.plugin_request("other-shebang", command="bin/py.js"), "neither a node script nor an executable"),
            ({**self.plugin_request("unpinned"), "packages": self.plugin_request("unpinned")["packages"][:1]}, "@acme/acp-helper@1.0.0 is not in the package list Paws sent"),
        ):
            with self.subTest(request=request["id"]):
                status = self.process([request, self.request("claude", "2.0.0", "claude-" + request["id"])])
                self.assertEqual(status["agents"]["acme-agent"]["request"]["status"], "failed")
                self.assertIn(error, status["agents"]["acme-agent"]["request"]["error"])
                self.assertEqual(status["agents"]["claude"]["request"]["status"], "installed")
                self.assertFalse((self.base / "plugin-bin/acme-agent").exists())
        for command in ("node dist/acp.js", "../codex/2.0.0/x.js", "/bin/sh", "dist/../../x", "a;rm -rf /"):
            content = json.dumps({"format": 1, "requests": [self.plugin_request("x", command=command)]})
            with self.subTest(command=command), self.assertRaises(ValueError):
                release.parse_agent_requests(content)
        for agent in ("codex", "grok", "../x"):
            content = json.dumps({"format": 1, "requests": [{**self.plugin_request("x"), "agent": agent}]})
            with self.subTest(agent=agent), self.assertRaises(ValueError):
                release.parse_agent_requests(content)



    def paired_request(self, version="1.0.0", cli="4.3.2"):
        platforms = ["linux-x64", "linux-arm64"]
        files = {p: f"dist/{p}.js" for p in platforms}
        self.publish_plugin(version, {path: (node_agent("acp-" + p, version), 0o644) for p, path in files.items()})
        adapter = self.plugin_request("pair-" + version.replace(".", "-"), version, files)
        pin = {"kind": "package", "package": "@pmdroid/paws-plugin-codex", "version": version, "sha256": "a" * 64}
        review = {}
        for platform in platforms:
            name = "@acme/review-" + platform
            metadata = {"scripts": {"postinstall": f"touch {self.marker}"}}
            self.registry.publish(name, cli, metadata, {"cli.js": (node_agent(name, cli), 0o755)})
            self.addCleanup(lambda n=name: self.registry.packuments.pop(n, None))
            checksum = self.registry.packuments[name]["versions"][cli]["dist"]["integrity"]
            review[platform] = {"version": cli, "integrity": checksum,
                                "packages": [{"name": name, "version": cli, "integrity": checksum}],
                                "program": {"package": name, "command": "cli.js"}}
        return {**adapter, "agent": "codex", "implementation": pin, "review": review}

    def test_two_programs_on_both_platforms_preserve_the_builtin(self):
        self.installed_one()
        for arch in ("x64", "arm64"):
            with self.subTest(arch=arch), mock.patch.object(self.installer.release, "ARCHITECTURE", (arch,)):
                target = self.paired_request()
                result = self.process([target])["agents"]["codex"]["request"]
                self.assertEqual(result["status"], "installed", result)
                self.assertEqual(result["programs"]["review"]["version"], "4.3.2")
                self.assertFalse(self.marker.exists())
                for directory, name in [("plugin-bin", "acp-linux-"), ("plugin-review-bin", "@acme/review-linux-")]:
                    process, answer = self.session(f"../{directory}/codex")
                    self.assertEqual(answer["result"]["name"], name + arch)
                    self.finish(process)
                self.process([])
                self.assertEqual(self.current("codex"), "1.0.0")

    def test_our_own_package_lists_only_the_agent_and_its_builds(self):
        self.installed_one()
        target = self.paired_request()
        helper = target["packages"].pop()
        self.assertEqual(helper["name"], "@acme/acp-helper")
        result = self.process([target])["agents"]["codex"]["request"]
        self.assertEqual(result["status"], "installed", result)
        self.process([])
        changed = {**target, "id": "changed", "packages": [*target["packages"], {**helper, "integrity": "sha512-" + "A" * 86 + "=="}]}
        self.assertIn("does not carry the integrity", self.process([changed])["agents"]["codex"]["request"]["error"])
        two = {**target, "id": "two", "packages": [*target["packages"], helper, {**helper, "version": "1.1.0"}]}
        self.assertIn("one version per pinned name", self.process([two])["agents"]["codex"]["request"]["error"])

    def test_platform_builds_published_under_one_name_follow_their_carrier(self):
        pin = lambda name, version: {"name": name, "version": version, "integrity": "sha512-" + "A" * 86 + "=="}
        packages = [pin("@acme/acp", "3.0.0"), pin("@acme/cli", "1.2.0"), pin("@acme/cli", "1.2.0-linux-x64"), pin("@acme/cli", "1.2.0-linux-arm64")]
        self.assertEqual(self.installer.native_pins(packages, "@acme/acp"), {"@acme/cli": "1.2.0"})

    def test_an_adapter_in_a_package_per_platform(self):
        self.installed_one()
        names = {p: "@acme/cli-" + p for p in ("linux-x64", "linux-arm64")}
        for name in names.values():
            self.registry.publish(name, "1.0.0", {}, {"bin/cli.js": (node_agent(name, "1.0.0"), 0o755)})
            self.addCleanup(lambda n=name: self.registry.packuments.pop(n, None))
        pins = {p: {"name": n, "version": "1.0.0", "integrity": self.registry.packuments[n]["versions"]["1.0.0"]["dist"]["integrity"]} for p, n in names.items()}
        target = {**self.paired_request(), "agent": "opencode", "integrity": pins["linux-x64"]["integrity"], "packages": list(pins.values()), "program": {"package": names, "command": "bin/cli.js"}}
        target["implementation"]["package"] = "@pmdroid/paws-plugin-opencode"
        del target["review"]
        for arch in ("x64", "arm64"):
            with self.subTest(arch=arch), mock.patch.object(self.installer.release, "ARCHITECTURE", (arch,)):
                result = self.process([target])["agents"]["opencode"]["request"]
                self.assertEqual(result["status"], "installed", result)
                self.assertEqual(result["programs"]["adapter"]["integrity"], pins["linux-" + arch]["integrity"])
                process, answer = self.session("../plugin-bin/opencode")
                self.assertEqual(answer["result"]["name"], names["linux-" + arch])
                self.finish(process)
                self.assertEqual(self.process([target])["agents"]["opencode"]["request"]["status"], "installed")
                self.process([])
        unpinned = {**target, "id": "unpinned", "packages": [pins["linux-arm64" if ARCH == "x64" else "linux-x64"]]}
        self.assertIn("sent no integrity", self.process([unpinned])["agents"]["opencode"]["request"]["error"])
        for wrong in ({**target, "agent": "acme-agent"}, {**target, "program": {"package": {"linux-x64": names["linux-x64"]}, "command": "bin/cli.js"}}):
            with self.assertRaises(ValueError):
                release.parse_agent_requests(json.dumps({"format": 1, "requests": [wrong]}))

    def test_missing_native_program_and_invalid_role(self):
        target = self.paired_request()
        del target["review"]["linux-" + ARCH]
        result = self.process([target])["agents"]["codex"]["request"]
        self.assertEqual(result["programs"]["review"]["status"], "unavailable")
        self.assertIn(ARCH, result["programs"]["review"]["reason"])
        self.assertFalse((self.base / "plugin-review-bin/codex").exists())
        process, answer = self.session("../plugin-bin/codex")
        self.assertEqual(answer["result"]["name"], "acp-linux-" + ARCH)
        self.finish(process)
        for extra in ({"shell": {}}, {"implementation": {**target["implementation"], "package": "@other/agent"}},
                      {"review": {"linux-arm64": {"program": "../cli"}}}):
            with self.assertRaises(ValueError):
                release.parse_agent_requests(json.dumps({"format": 1, "requests": [{**target, **extra}]}))

    def test_review_turn_holds_its_pair_during_update_and_withdrawal(self):
        self.process([self.paired_request()])
        process, _ = self.session("../plugin-review-bin/codex")
        folder = self.base / "plugin-agents/codex"
        def update(_):
            self.assertEqual(os.readlink(folder / "current"), "1.0.0")
            for version in ("1.0.0", "2.0.0"):
                for program in (".paws-program", ".paws-review"):
                    self.assertTrue((folder / version / program).is_file())
            self.finish(process)
        next_pair = self.paired_request(cli="4.3.3")
        next_pair["implementation"]["version"] = "2.0.0"
        result = self.process([{**next_pair, "id": "review-update"}], update)
        self.assertEqual(result["agents"]["codex"]["current"], "2.0.0")
        live, answer = self.session("../plugin-review-bin/codex")
        self.assertEqual(answer["result"]["version"], "4.3.3")
        def withdrawn(_):
            self.assertFalse((self.base / "plugin-review-bin/codex").exists())
            self.assertFalse((self.base / "plugin-bin/codex").exists())
            self.assertTrue((folder / "2.0.0/.paws-review").exists())
            self.finish(live)
        self.process([], withdrawn)
        self.assertFalse(folder.exists())

    def test_replay_cannot_switch_between_plugin_and_builtin(self):
        plugin = self.paired_request()
        builtin = self.request("codex", "2.0.0", plugin["id"], native="2.0.0")
        for first, other in [(plugin, builtin), (builtin, plugin)]:
            self.assertEqual(self.process([first])["agents"]["codex"]["request"]["status"], "installed")
            for _ in range(2):
                self.assertEqual(self.process([other])["agents"]["codex"]["request"]["status"], "failed")
                self.assertEqual((self.base / "plugin-review-bin/codex").exists(), first is plugin)
            self.process([])
        self.assertEqual(self.current("codex"), "2.0.0")

    def test_changed_request_and_missing_review_receipt_are_refused(self):
        target = self.paired_request()
        self.process([target])
        changed = {**target, "implementation": {**target["implementation"], "sha256": "b" * 64}}
        self.assertEqual(self.process([changed])["agents"]["codex"]["request"]["status"], "failed")
        record = self.base / "plugin-agents/codex/1.0.0/review/4.3.2/.paws-packages.json"
        record.unlink()
        self.assertEqual(self.process([{**target, "id": "again"}])["agents"]["codex"]["request"]["status"], "failed")

    def test_interrupted_pair_and_wrong_review_pin_leave_old_version(self):
        self.process([self.paired_request()])
        folder = self.base / "plugin-agents/codex"
        target = self.paired_request("2.0.0")
        with mock.patch.object(self.installer, "install_review", side_effect=OSError("disk full")):
            self.assertEqual(self.process([target])["agents"]["codex"]["request"]["status"], "failed")
        self.assertFalse((folder / "2.0.0").exists())
        self.assertEqual(os.readlink(folder / "current"), "1.0.0")
        broken = json.loads(json.dumps(target))
        broken["review"]["linux-" + ARCH]["integrity"] = "sha512-" + "A"*86 + "=="
        failed = self.process([{**broken, "id": "bad-pin"}])["agents"]["codex"]["request"]
        self.assertEqual(failed["status"], "failed")
        self.assertIn("integrity", failed["error"])
        self.assertEqual(os.readlink(folder / "current"), "1.0.0")
        self.assertFalse((folder / "2.0.0").exists())
        (folder / ".install-killed").mkdir()
        self.assertEqual(self.process([{**target, "id": "retry"}])["agents"]["codex"]["current"], "2.0.0")
        self.assertFalse((folder / ".install-killed").exists())
        self.assertEqual(self.process([{**broken, "id": "changed"}])["agents"]["codex"]["request"]["status"], "failed")


class FakeDockerHost:
    """A fake root for rootless Docker setup: accounts, groups, the files it writes, and recording systemctl, usermod and gpasswd."""

    UNIT = """[Unit]
Description=Rootless Docker daemon for Paws runner work
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=paws-runner
Group=paws-runner
RuntimeDirectory=paws-docker
RuntimeDirectoryMode=0700
Environment=XDG_RUNTIME_DIR=/run/paws-docker
Environment=HOME=/var/lib/paws-runner-docker
Environment=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
ExecStart=/usr/lib/paws-runner-package/dockerd-rootless.sh --data-root /var/lib/paws-runner-docker/data --exec-root /run/paws-docker/exec --pidfile /run/paws-docker/docker.pid --host unix:///run/paws-docker/docker.sock --exec-opt native.cgroupdriver=cgroupfs
Delegate=yes
KillMode=mixed
Restart=on-failure
RestartSec=5s
LimitNOFILE=infinity
LimitNPROC=infinity
TasksMax=infinity

[Install]
WantedBy=multi-user.target
"""
    AGENT_UNIT = """[Unit]
Description=Rootless Docker daemon for Paws agent jobs as paws-agent
ConditionUser=paws-agent

[Service]
Type=simple
Environment=HOME=/var/lib/paws-agent-docker
Environment=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin
ExecStart=/usr/lib/paws-runner-package/dockerd-rootless.sh --data-root /var/lib/paws-agent-docker/data --exec-root /run/paws-agent-docker/exec --pidfile /run/paws-agent-docker/docker.pid --host unix:///run/paws-agent-docker/docker.sock --exec-opt native.cgroupdriver=systemd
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
    AGENT_COMMANDS = [
        "systemctl daemon-reload",
        "systemd-tmpfiles --create {root}/etc/tmpfiles.d/paws-agent-docker.conf",
        "loginctl enable-linger paws-agent",
        "systemctl restart -- user@{uid}.service",
        "systemctl --user --machine=paws-agent@ start -- dbus.socket",
        "systemctl --global enable -- paws-agent-docker.service",
        "systemctl --user --machine=paws-agent@ daemon-reload",
        "systemctl --user --machine=paws-agent@ restart -- paws-agent-docker.service",
    ]

    def __init__(self, installer, root, members=(), agent_user="runner"):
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
        (root / "etc/paws-runner/config.json").write_text(json.dumps({"agentUser": agent_user}))
        launcher = root / "usr/lib/paws-runner-package/dockerd-rootless.sh"
        launcher.parent.mkdir(parents=True)
        shutil.copyfile(pathlib.Path(sys.argv[1]).with_name("dockerd-rootless.sh"), launcher)
        launcher.chmod(0o755)
        (root / "usr/lib/systemd/user").mkdir(parents=True)
        (root / "usr/lib/systemd/user/dbus.socket").write_text("[Socket]\n")
        self.probe = "ready"
        self.probes = []
        self.shared = False

    def tool(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)

    def path(self, name):
        return self.root / name.lstrip("/")

    def commands(self):
        return self.log.read_text().splitlines()

    def agent_commands(self):
        return [command.format(root=self.root, uid=self.accounts["paws-agent"].pw_uid) for command in self.AGENT_COMMANDS]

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
            mock.patch.object(installer, "RUNNER_CONFIG", self.path("/etc/paws-runner/config.json")),
            mock.patch.object(installer, "AGENT_DOCKER_UNIT", self.path("/etc/systemd/user/paws-agent-docker.service")),
            mock.patch.object(installer, "AGENT_DOCKER_TMPFILES", self.path("/etc/tmpfiles.d/paws-agent-docker.conf")),
            mock.patch.object(installer, "USER_DELEGATE", self.path("/etc/systemd/system/user@.service.d/delegate.conf")),
            mock.patch.object(installer, "LOGINCTL", str(self.bin / "loginctl")),
            mock.patch.object(installer, "LINGER", self.path("/var/lib/systemd/linger")),
            mock.patch.object(installer, "DOCKER_USER_BUS", self.path("/usr/lib/systemd/user/dbus.socket")),
            mock.patch.object(installer, "TMPFILES", str(self.bin / "systemd-tmpfiles")),
            mock.patch.object(installer, "AGENT_DOCKER_DATA", self.path("/var/lib/paws-agent-docker")),
            mock.patch.object(installer, "DOCKER_PATH", str(self.bin)),
            mock.patch.object(installer, "DOCKER_LAUNCHER", self.path("/usr/lib/paws-runner-package/dockerd-rootless.sh")),
            mock.patch.object(installer, "DOCKER_UNIT", self.path("/etc/systemd/system/paws-docker.service")),
            mock.patch.object(installer, "DOCKER_DATA", self.path("/var/lib/paws-runner-docker")),
            mock.patch.object(installer, "DOCKER_SUBORDINATE", {"uid": self.path("/etc/subuid"), "gid": self.path("/etc/subgid")}),
            mock.patch.object(installer, "DOCKER_GROUP_GRANT", self.path("/state/docker-group.json")),
            mock.patch.object(installer, "SYSTEMCTL", str(self.bin / "systemctl")),
            mock.patch.object(installer, "USERMOD", str(self.bin / "usermod")),
            mock.patch.object(installer, "GPASSWD", str(self.bin / "gpasswd")),
        ]

    def docker_probe(self, account, socket, tries=30):
        self.probes.append((account, socket))
        owner = "paws-agent" if socket == "/run/paws-agent-docker/docker.sock" else "paws-runner"
        return self.probe if account == owner or self.shared else "permission-denied"

    def snapshot(self):
        return {str(path.relative_to(self.root)): (path.read_bytes() if path.is_file() else None, stat.S_IMODE(path.lstat().st_mode)) for path in sorted(self.root.rglob("*")) if path != self.log}


def fake_install(order=None):
    """install() without the release: runs `prepare`, then starts the stop-to-start phase it would stop the runner in."""
    def install(manifest, artifact, fingerprint, reinstall=False, prepare=lambda: None, journal=None, defer=None):
        prepared = prepare()
        journal.start("stop-to-start")
        if order is not None:
            order.append(("install",))
        return {"installed": True}, prepared
    return install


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
            self.installer.validate_identity_separation()

    def test_grant_with_agent_user_runner_sets_up_only_the_paws_runner_daemon(self):
        host = self.host
        host.path("/etc/subuid").write_text("pascal:100000:65536\nbuilder:300000:10000\n")
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("granted", True), report)
        self.assertEqual(host.path("/etc/systemd/system/paws-docker.service").read_text(), FakeDockerHost.UNIT)
        self.assertFalse(host.path("/etc/systemd/system/paws-agent@.service.d").exists())
        data = host.path("/var/lib/paws-runner-docker").lstat()
        self.assertTrue(stat.S_ISDIR(data.st_mode))
        self.assertEqual((data.st_uid, data.st_gid, stat.S_IMODE(data.st_mode)), (host.accounts["paws-runner"].pw_uid, host.accounts["paws-runner"].pw_gid, 0o700))
        # Why: The highest range ends at 310000; the next 65536-aligned id is 327680. An empty file starts at 100000.
        self.assertEqual(host.path("/etc/subuid").read_text(), "pascal:100000:65536\nbuilder:300000:10000\npaws-runner:327680:65536\n")
        self.assertEqual(host.path("/etc/subgid").read_text(), "paws-runner:100000:65536\n")
        self.assertEqual(host.commands(), ["usermod --add-subuids 327680-393215 paws-runner", "usermod --add-subgids 100000-165535 paws-runner", "systemctl daemon-reload", "systemctl enable -- paws-docker.service", "systemctl restart -- paws-docker.service"])
        self.assertIn("/run/paws-docker/docker.sock", report["message"])
        self.assertEqual(report["agentJobs"], {"user": "paws-runner", "daemon": "paws-docker.service", "socket": "/run/paws-docker/docker.sock", "reachable": True})
        self.assertFalse(host.path("/etc/systemd/system/paws-agent-docker.service").exists())
        self.assertEqual(host.probes, [("paws-runner", "/run/paws-docker/docker.sock"), ("paws-agent", "/run/paws-docker/docker.sock")])
        self.assertNotIn("dockerGroup", report)

    def test_grant_with_agent_user_paws_agent_sets_up_a_separate_daemon_for_paws_agent(self):
        host = FakeDockerHost(self.installer, pathlib.Path(self.temporary.name) / "agent", agent_user="paws-agent")
        # Why: paws-agent is the test's own user here too, so its data directory can be given to it without root.
        host.accounts["paws-agent"] = SimpleNamespace(pw_name="paws-agent", pw_uid=host.accounts["paws-runner"].pw_uid, pw_gid=host.accounts["paws-runner"].pw_gid)
        report = self.configure("grant", host)
        self.assertEqual((report["status"], report["changed"]), ("granted", True), report)
        self.assertEqual(report["agentJobs"], {"user": "paws-agent", "daemon": "paws-agent-docker.service", "socket": "/run/paws-agent-docker/docker.sock", "reachable": True})
        self.assertEqual(host.path("/etc/systemd/user/paws-agent-docker.service").read_text(), FakeDockerHost.AGENT_UNIT)
        self.assertEqual(host.path("/etc/systemd/system/user@.service.d/delegate.conf").read_text(), "[Service]\nDelegate=cpu cpuset io memory pids\n")
        self.assertEqual(host.path("/etc/tmpfiles.d/paws-agent-docker.conf").read_text(), "d /run/paws-agent-docker 0700 paws-agent paws-agent -\n")
        self.assertFalse(host.path("/etc/systemd/system/paws-docker.service").exists())
        self.assertFalse(host.path("/etc/systemd/system/paws-agent-docker.service").exists())
        self.assertTrue(host.path("/var/lib/paws-agent-docker").is_dir())
        self.assertFalse(host.path("/var/lib/paws-runner-docker").exists())
        self.assertEqual(host.path("/etc/subuid").read_text(), "paws-agent:100000:65536\n")
        self.assertEqual(host.commands(), ["usermod --add-subuids 100000-165535 paws-agent", "usermod --add-subgids 100000-165535 paws-agent", *host.agent_commands()])
        self.assertEqual(host.probes, [("paws-agent", "/run/paws-agent-docker/docker.sock"), ("paws-runner", "/run/paws-agent-docker/docker.sock")])

    def test_switching_agent_user_moves_docker_to_the_new_account_and_back(self):
        self.configure("grant")
        self.host.path("/etc/paws-runner/config.json").write_text(json.dumps({"agentUser": "paws-agent"}))
        self.host.accounts["paws-agent"] = SimpleNamespace(pw_name="paws-agent", pw_uid=self.host.accounts["paws-runner"].pw_uid, pw_gid=self.host.accounts["paws-runner"].pw_gid)
        self.host.log.write_text("")
        report = self.configure(None)
        self.assertEqual((report["status"], report["agentJobs"]["daemon"]), ("granted", "paws-agent-docker.service"))
        self.assertFalse(self.host.path("/etc/systemd/system/paws-docker.service").exists())
        self.assertEqual(self.host.commands()[:2], ["systemctl disable --now -- paws-docker.service", "systemctl daemon-reload"])
        self.host.path("/etc/paws-runner/config.json").write_text(json.dumps({"agentUser": "runner"}))
        self.host.log.write_text("")
        report = self.configure(None)
        self.assertEqual((report["status"], report["agentJobs"]["user"]), ("granted", "paws-runner"))
        self.assertEqual(self.host.commands()[:2], ["systemctl --user --machine=paws-agent@ stop -- paws-agent-docker.service", "systemctl --global disable -- paws-agent-docker.service"])
        self.assertNotIn("loginctl disable-linger paws-agent", self.host.commands())
        self.assertFalse(self.host.path("/etc/systemd/user/paws-agent-docker.service").exists())
        self.assertFalse(self.host.path("/etc/tmpfiles.d/paws-agent-docker.conf").exists())
        self.assertEqual(sorted(path.name for path in self.host.path("/etc/systemd/system").iterdir()), ["paws-docker.service", "user@.service.d"])
        self.assertEqual(self.configure("deny")["status"], "declined")
        self.assertEqual(sorted(path.name for path in self.host.path("/etc/systemd/system").iterdir()), ["user@.service.d"])

    def linger(self, host=None):
        host = host or self.host
        with contextlib.ExitStack() as stack:
            for patch in host.patches():
                stack.enter_context(patch)
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            return self.installer.configure_agent_linger()

    def test_the_agent_account_gets_linger_whether_or_not_docker_is_granted(self):
        for agent_user, account in (("paws-agent", "paws-agent"), ("runner", "paws-runner")):
            host = FakeDockerHost(self.installer, pathlib.Path(self.temporary.name) / agent_user, agent_user=agent_user)
            self.assertEqual(self.configure("deny", host)["status"], "declined")
            report = self.linger(host)
            self.assertEqual((report["status"], report["changed"]), ("enabled", True), report)
            self.assertEqual(host.commands(), [f"loginctl enable-linger {account}"])
            self.assertIn(account, report["message"])

    def test_declining_docker_keeps_the_agent_accounts_linger(self):
        host = FakeDockerHost(self.installer, pathlib.Path(self.temporary.name) / "kept", agent_user="paws-agent")
        host.accounts["paws-agent"] = SimpleNamespace(pw_name="paws-agent", pw_uid=host.accounts["paws-runner"].pw_uid, pw_gid=host.accounts["paws-runner"].pw_gid)
        self.configure("grant", host)
        host.path("/var/lib/systemd/linger").mkdir(parents=True)
        host.path("/var/lib/systemd/linger/paws-agent").touch()
        host.log.write_text("")
        self.assertEqual(self.configure("deny", host)["status"], "declined")
        report = self.linger(host)
        self.assertEqual((report["status"], report["changed"]), ("enabled", False), report)
        self.assertNotIn("loginctl disable-linger paws-agent", host.commands())
        self.assertFalse(any(command.startswith("loginctl") for command in host.commands()), host.commands())

    def test_switching_agent_user_moves_linger_to_the_new_account(self):
        self.host.path("/var/lib/systemd/linger").mkdir(parents=True)
        self.host.path("/var/lib/systemd/linger/paws-agent").touch()
        report = self.linger()
        self.assertEqual((report["status"], report["changed"]), ("enabled", True), report)
        self.assertEqual(self.host.commands(), ["loginctl disable-linger paws-agent", "loginctl enable-linger paws-runner"])

    def test_a_failed_linger_is_reported_with_what_it_blocks(self):
        self.host.tool("loginctl", "echo 'Could not enable linger: Access denied' >&2\nexit 1\n")
        report = self.linger()
        self.assertEqual(report["status"], "enable-failed")
        self.assertIn("Access denied", report["message"])
        self.assertIn("Sandboxed helper turns cannot start", report["message"])

    def test_paws_agent_docker_needs_dbus_user_session(self):
        host = FakeDockerHost(self.installer, pathlib.Path(self.temporary.name) / "nobus", agent_user="paws-agent")
        host.path("/usr/lib/systemd/user/dbus.socket").unlink()
        report = self.configure("grant", host)
        self.assertEqual(report["status"], "missing-prerequisites")
        self.assertIn("dbus-user-session", report["message"])
        self.assertEqual(host.commands(), [])

    def test_docker_check_reports_a_running_daemon_without_cgroups(self):
        self.host.probe = "no-cgroups"
        with contextlib.ExitStack() as stack:
            for patch in self.host.patches():
                stack.enter_context(patch)
            report = self.installer.docker_check()
        self.assertEqual((report["status"], report["agentJobs"]["user"], report["changed"]), ("no-cgroups", "paws-runner", False))
        self.assertIn("CgroupDriver is none", report["message"])
        self.assertEqual(self.host.commands(), [])

    def test_a_daemon_without_cgroups_is_reported_with_the_fix(self):
        self.host.probe = "no-cgroups"
        report = self.configure("grant")
        self.assertEqual((report["status"], report["agentJobs"]["reachable"]), ("no-cgroups", True))
        self.assertIn("CgroupDriver is none", report["message"])
        self.assertIn("systemd user manager", report["message"])

    def test_each_daemon_socket_is_closed_to_the_other_account(self):
        units = self.installer.DOCKER_UNIT_CONTENTS
        for line in ("User=paws-runner", "Group=paws-runner", "RuntimeDirectory=paws-docker", "RuntimeDirectoryMode=0700", "--host unix:///run/paws-docker/docker.sock "):
            self.assertIn(line, units["runner"])
        for line in ("ConditionUser=paws-agent", "--host unix:///run/paws-agent-docker/docker.sock "):
            self.assertIn(line, units["paws-agent"])
        self.host.shared = True
        report = self.configure("grant")
        self.assertEqual(report["status"], "not-isolated")
        self.assertIn("paws-agent can open /run/paws-docker/docker.sock", report["message"])

    def test_a_second_grant_changes_nothing(self):
        self.configure("grant")
        before = self.host.snapshot()
        self.host.log.write_text("")
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("ready", False))
        self.assertEqual(self.host.snapshot(), before)
        self.assertEqual(self.host.commands(), ["systemctl enable --now -- paws-docker.service"])

    def test_a_missing_prerequisite_is_reported_and_nothing_is_set_up(self):
        for name in ("slirp4netns", "newgidmap"):
            (self.host.bin / name).unlink()
        before = self.host.snapshot()
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("missing-prerequisites", False))
        self.assertIn("needs slirp4netns, uidmap", report["message"])
        self.assertNotIn("rootlesskit", report["message"])
        self.assertFalse(self.host.path("/etc/systemd/system/paws-docker.service").exists())
        self.assertEqual((self.host.snapshot(), self.host.commands()), (before, []))

    def test_package_configuration_finishes_when_a_prerequisite_is_missing(self):
        (self.host.bin / "rootlesskit").unlink()
        deb = load("deb-control")
        order = []
        state = pathlib.Path(self.temporary.name) / "debian-services.json"
        installer = deb.installer
        def command(arguments):
            order.append(tuple(arguments[1:]))
            return b""
        patches = [
            *self.host.patches(installer),
            mock.patch.object(deb, "RESTART", state),
            mock.patch.object(installer, "STATE", state.parent),
            mock.patch.object(deb, "active_services", lambda: ["paws-runner.service"]),
            mock.patch.object(deb, "enabled_services", lambda: []),
            mock.patch.object(deb, "bind_node_exporter", lambda: None),
            mock.patch.object(deb, "configure_user_namespaces", lambda: None),
            mock.patch.object(deb, "configure_runtime_path", lambda: None),
            mock.patch.object(installer.release, "verify_release", lambda arguments, root: ({"version": "1.0.0"}, None, "key")),
            mock.patch.object(installer.release, "command", command),
            mock.patch.object(installer, "prepare_agents", lambda artifact: None),
            mock.patch.object(installer, "install", fake_install()),
            mock.patch.object(installer, "finish_agents", lambda agents: {}),
            mock.patch.object(installer, "prune", lambda: {"removed": []}),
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
        self.assertIn(("start", "--", "paws-runner.service"), order)
        self.assertFalse(self.host.path("/etc/systemd/system/paws-docker.service").exists())

    def test_deny_removes_the_unit_and_keeps_the_data_and_ids(self):
        self.configure("grant")
        ids = (self.host.path("/etc/subuid").read_text(), self.host.path("/etc/subgid").read_text())
        self.host.path("/var/lib/paws-runner-docker/data").mkdir()
        self.host.log.write_text("")
        report = self.configure("deny")
        self.assertEqual((report["status"], report["changed"]), ("declined", True))
        self.assertFalse(self.host.path("/etc/systemd/system/paws-docker.service").exists())
        self.assertTrue(self.host.path("/var/lib/paws-runner-docker/data").is_dir())
        self.assertEqual((self.host.path("/etc/subuid").read_text(), self.host.path("/etc/subgid").read_text()), ids)
        self.assertEqual(self.host.commands(), ["systemctl disable --now -- paws-docker.service", "systemctl daemon-reload"])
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
        self.assertTrue(self.host.path("/etc/systemd/system/paws-docker.service").exists())

    def test_a_host_without_docker_engine_gets_no_daemon(self):
        self.configure("grant")
        (self.host.bin / "dockerd").unlink()
        report = self.configure("grant")
        self.assertEqual((report["status"], report["changed"]), ("absent", True))
        self.assertFalse(self.host.path("/etc/systemd/system/paws-docker.service").exists())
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

    def test_identity_validation_still_rejects_other_groups(self):
        self.host.members.write_text("paws-runner\npaws-agent\n")
        with self.assertRaisesRegex(ValueError, "unrelated supplemental group"):
            self.validate()
        self.host.members.write_text("paws-runner\n")
        self.host.groups["sudo"][1].append("paws-runner")
        with self.assertRaisesRegex(ValueError, "unrelated supplemental group"):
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
        self.assertFalse(self.host.path("/etc/systemd/system/paws-docker.service").exists())

    def test_postrm_remove_and_purge_clean_up_rootless_docker(self):
        package = load("deb-package")
        units = sorted(name for name in release.ASSETS if name.endswith((".service", ".socket", ".path")))
        for action in ("remove", "purge"):
            root = pathlib.Path(self.temporary.name) / action
            log = root / "systemctl.log"
            (root / "bin").mkdir(parents=True)
            (root / "bin/systemctl").write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> {shlex.quote(str(log))}\n')
            (root / "bin/systemctl").chmod(0o755)
            (root / "bin/loginctl").write_text(f'#!/bin/sh\nprintf "loginctl %s\\n" "$*" >> {shlex.quote(str(log))}\n')
            (root / "bin/loginctl").chmod(0o755)
            for name in ("etc/systemd/system/paws-docker.service", "etc/systemd/system/paws-agent-docker.service", "etc/systemd/user/paws-agent-docker.service", "etc/systemd/system/user@.service.d/delegate.conf", "etc/sysctl.d/60-paws-runner-userns.conf", "etc/profile.d/paws-runtime.sh", "etc/tmpfiles.d/paws-agent-docker.conf", "var/lib/paws-runner-docker/data/image", "var/lib/paws-agent-docker/data/image", "var/lib/systemd/linger/paws-agent"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text("x")
            (root / "etc/subuid").write_text("pascal:100000:65536\npaws-runner:165536:65536\npaws-agent:262144:65536\n")
            (root / "etc/subgid").write_text("paws-runner:100000:65536\npascal:165536:65536\npaws-agent:262144:65536\n")
            script = root / "postrm"
            script.write_text(package.postrm(units, str(root)))
            run = lambda argument: subprocess.run(["/bin/sh", str(script), argument], env={"PATH": f"{root / 'bin'}:/usr/bin:/bin", "LANG": "C"}, capture_output=True, timeout=30)
            for argument in ("remove", "purge") if action == "purge" else ("remove",):
                result = run(argument)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
            for unit in ("paws-docker.service", "paws-agent-docker.service"):
                self.assertFalse((root / "etc/systemd/system" / unit).exists())
                self.assertIn(f"disable --now -- {unit}", log.read_text().splitlines())
            self.assertIn("daemon-reload", log.read_text().splitlines())
            for line in ("--user --machine=paws-agent@ stop -- paws-agent-docker.service", "--global disable -- paws-agent-docker.service", "loginctl disable-linger paws-agent"):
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

    def test_package_configuration_sets_docker_access_before_the_runner_starts(self):
        deb = load("deb-control")
        order = []
        state = pathlib.Path(self.temporary.name) / "debian-services.json"
        installer = deb.installer
        def command(arguments):
            order.append(("systemctl", *arguments[1:]))
            if arguments[-1] == "paws-runner-packages.path":
                raise ValueError("systemctl failed")
            return b""
        def configure_docker_access(choice):
            order.append(("docker", choice))
            return {"status": "granted", "changed": True, "message": "Set up"}
        patches = [
            mock.patch.object(deb, "RESTART", state),
            mock.patch.object(installer, "STATE", state.parent),
            mock.patch.object(deb, "active_services", lambda: ["paws-runner.service"]),
            mock.patch.object(deb, "enabled_services", lambda: []),
            mock.patch.object(deb, "bind_node_exporter", lambda: None),
            mock.patch.object(deb, "configure_user_namespaces", lambda: None),
            mock.patch.object(deb, "configure_runtime_path", lambda: None),
            mock.patch.object(installer, "write_atomic", lambda path, content, mode: path.write_bytes(content)),
            mock.patch.object(installer.release, "verify_release", lambda arguments, root: ({"version": "1.0.0"}, None, "key")),
            mock.patch.object(installer.release, "command", command),
            mock.patch.object(installer, "prepare_agents", lambda artifact: order.append(("prepare_agents",))),
            mock.patch.object(installer, "install", fake_install(order)),
            mock.patch.object(installer, "finish_agents", lambda agents: order.append(("finish_agents",)) or {}),
            mock.patch.object(installer, "prune", lambda: {"removed": []}),
            mock.patch.object(installer, "configure_docker_access", configure_docker_access),
            mock.patch.object(installer, "configure_agent_linger", lambda: order.append(("linger",)) or {"status": "enabled"}),
            mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "grant"}),
        ]
        with contextlib.ExitStack() as stack:
            for patch in patches:
                stack.enter_context(patch)
            output = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            warnings = stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            deb.configure()
        self.assertIn("Could not enable paws-runner-packages.path", warnings.getvalue())
        self.assertEqual(json.loads(output.getvalue())["pruned"], {"removed": []})
        self.assertFalse(state.exists())
        self.assertEqual(order[0][1], "list-units")
        self.assertEqual(order[1:8], [("prepare_agents",), ("install",), ("finish_agents",), ("docker", "grant"), ("linger",), ("systemctl", "enable", "--now", "--", "paws-runner-packages.path"), ("systemctl", "start", "--", "paws-runner.service")])
        with mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "maybe"}), mock.patch.object(installer.release, "verify_release", lambda arguments, root: self.fail("configured with an invalid choice")):
            with self.assertRaisesRegex(ValueError, "grant or deny"):
                deb.configure()


class StateDirectories(unittest.TestCase):
    IDS = {"paws-runner": 60980, "paws-agent": 60979, "paws-results": 60981}

    def setUp(self):
        self.installer = load("install")
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-state-directories-")
        self.root = pathlib.Path(self.temporary.name)
        self.gids = dict(self.IDS)
        self.stack = contextlib.ExitStack()
        self.stack.enter_context(mock.patch.object(self.installer.pwd, "getpwnam", lambda name: SimpleNamespace(pw_uid=self.IDS[name])))
        self.stack.enter_context(mock.patch.object(self.installer.grp, "getgrnam", lambda name: SimpleNamespace(gr_gid=self.gids[name])))
        self.layout = {path: SimpleNamespace(st_mode=stat.S_IFDIR | mode, st_uid=self.IDS[owner], st_gid=self.IDS[group]) for path, owner, group, mode in self.installer.STATE_DIRECTORIES}

    def tearDown(self):
        self.stack.close()
        self.temporary.cleanup()

    def validate(self):
        self.installer.validate_state_directories(lambda path: self.layout[path])

    def test_tmpfiles_creates_what_the_installer_validates(self):
        tmpfiles = pathlib.Path(sys.argv[1]).with_name("paws-runner.tmpfiles").read_text().splitlines()
        created = [(path, owner, group, int(mode, 8)) for kind, path, mode, owner, group, _ in (line.split() for line in tmpfiles) if kind == "d" and path.startswith("/var/lib/")]
        self.assertEqual(created, list(self.installer.STATE_DIRECTORIES))

    def test_shared_trees_belong_to_the_runner_and_reach_agents_through_a_group(self):
        shared = {path: (owner, group, mode) for path, owner, group, mode in self.installer.STATE_DIRECTORIES if path in self.installer.SHARED_DIRECTORIES}
        self.assertEqual(shared, {
            "/var/lib/paws-agent": ("paws-runner", "paws-agent", 0o2770),
            "/var/lib/paws-agent-tasks": ("paws-runner", "paws-agent", 0o2770),
            "/var/lib/paws-agent-results": ("paws-runner", "paws-results", 0o2770),
        })
        self.validate()

    def test_validation_refuses_the_earlier_private_layout_and_other_access(self):
        for path, mode in (("/var/lib/paws-agent", 0o700), ("/var/lib/paws-agent-tasks", 0o711), ("/var/lib/paws-agent-results", 0o750), ("/var/lib/paws-agent", 0o2777), ("/var/lib/paws-agent", 0o770)):
            with self.subTest(path=path, mode=oct(mode)):
                before = self.layout[path]
                self.layout[path] = SimpleNamespace(st_mode=stat.S_IFDIR | mode, st_uid=before.st_uid, st_gid=before.st_gid)
                try:
                    with self.assertRaisesRegex(ValueError, path):
                        self.validate()
                finally:
                    self.layout[path] = before

    def test_validation_refuses_a_tree_outside_the_agent_group(self):
        self.gids["paws-agent"] = 60990
        with self.assertRaisesRegex(ValueError, "/var/lib/paws-agent$"):
            self.validate()

    def test_an_upgrade_adopts_earlier_trees_group_shared_with_setgid_only_on_the_roots(self):
        for name in ("agent/.paws-accounts/binding/.claude", "results/01K00000000000000000000000"):
            (self.root / name).mkdir(parents=True, mode=0o700)
        (self.root / "results/01K00000000000000000000000").chmod(0o750)
        (self.root / "agent/.paws-accounts/binding/account.json").write_text("{}")
        (self.root / "agent/.paws-accounts/binding/account.json").chmod(0o600)
        modes, owners = {}, {}
        with mock.patch.object(self.installer.os, "chmod", lambda path, mode: modes.__setitem__(str(pathlib.Path(path).relative_to(self.root)), mode)), mock.patch.object(self.installer.os, "lchown", lambda path, uid, gid: owners.__setitem__(str(pathlib.Path(path).relative_to(self.root)), (uid, gid))):
            self.installer.adopt_tree(self.root / "agent", 60980, 60979, 0o2770, self.installer.SHARED_DIRECTORIES["/var/lib/paws-agent"])
            self.installer.adopt_tree(self.root / "results", 60980, 60981, 0o2770, self.installer.SHARED_DIRECTORIES["/var/lib/paws-agent-results"])
        self.assertEqual(modes, {
            "agent": 0o2770,
            "agent/.paws-accounts": 0o770,
            "agent/.paws-accounts/binding": 0o770,
            "agent/.paws-accounts/binding/.claude": 0o770,
            "results": 0o2770,
            "results/01K00000000000000000000000": 0o750,
        })
        self.assertEqual(owners["agent/.paws-accounts/binding/account.json"], (60980, 60979))
        self.assertEqual(owners["results/01K00000000000000000000000"], (60980, 60981))

    def test_an_upgrade_adopts_work_and_cache_without_walking_them(self):
        agent = self.root / "agent"
        run = agent / "work/01K00000000000000000000000/.venv/lib"
        run.mkdir(parents=True, mode=0o700)
        for index in range(10000):
            (run / f"{index}.py").touch(mode=0o600)
        (agent / ".cache/bun").mkdir(parents=True, mode=0o700)
        (agent / ".cache/bun/blob").touch(mode=0o600)
        (agent / ".paws-skills").mkdir(mode=0o700)
        (agent / ".paws-skills/skill.md").touch(mode=0o640)
        calls = []
        with mock.patch.object(self.installer.os, "chmod", lambda path, mode: calls.append(("chmod", str(pathlib.Path(path).relative_to(self.root)), mode))), mock.patch.object(self.installer.os, "lchown", lambda path, uid, gid: calls.append(("lchown", str(pathlib.Path(path).relative_to(self.root)), (uid, gid)))):
            self.installer.adopt_tree(agent, 60980, 60979, 0o2770, self.installer.SHARED_DIRECTORIES["/var/lib/paws-agent"], frozenset(), {agent / "work", agent / ".cache"})
        self.assertEqual(sorted(calls), sorted([
            ("lchown", "agent", (60980, 60979)), ("chmod", "agent", 0o2770),
            ("lchown", "agent/work", (60980, 60979)), ("chmod", "agent/work", 0o770),
            ("lchown", "agent/.cache", (60980, 60979)), ("chmod", "agent/.cache", 0o770),
            ("lchown", "agent/.paws-skills", (60980, 60979)), ("chmod", "agent/.paws-skills", 0o770),
            ("lchown", "agent/.paws-skills/skill.md", (60980, 60979)),
        ]))
        self.assertEqual(self.installer.UNWALKED, {pathlib.Path("/var/lib/paws-agent/work"), pathlib.Path("/var/lib/paws-agent/.cache")})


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
    """systemctl and the release's Bun for install(): records every call; `active` lists running executions."""

    def __init__(self):
        self.calls = []
        self.active = b""
        self.broken = False

    def __call__(self, arguments):
        if arguments[0] != "/usr/bin/systemctl":
            return release.BUN_VERSION.encode() if arguments[1:] == ["--version"] else b""
        self.calls.append(tuple(arguments[1:]))
        if self.broken:
            raise ValueError("Required command failed: /usr/bin/systemctl")
        if arguments[1] == "list-units":
            return self.active
        if arguments[1] == "list-unit-files":
            return b"paws-runner.service enabled\n"
        return b""

    def verbs(self):
        return [call[0] for call in self.calls]


PREINST_CONTROL = """import importlib.util, os, pathlib
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location("deb_control", {deb_control!r})
deb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deb)
deb.ROOT = pathlib.Path(__file__).parent
deb.installer.STATE = pathlib.Path({state!r})
# Security: Only root can own the record outside a namespace; admitted_release insists on it.
pathlib.Path.lstat = lambda path: SimpleNamespace(st_uid=0, st_mode=os.lstat(path).st_mode)
deb.main()
"""


class RunnerUpgrade(unittest.TestCase):
    """deb-control.py configure against a temp root and a fake systemctl."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-runner-upgrade-")
        self.root = pathlib.Path(self.temporary.name)
        self.deb = load("deb-control")
        self.installer = self.deb.installer
        self.apt_source = self.deb.write_apt_source
        self.base = self.root / "opt/paws-runner"
        self.state = self.root / "state"
        self.state.mkdir()
        (self.base / "releases/1.2.2").mkdir(parents=True)
        (self.base / "current").symlink_to(self.base / "releases/1.2.2")
        self.artifact = self.root / "artifact.tar"
        with tarfile.open(self.artifact, "w") as archive:
            for name in sorted(release.REQUIRED):
                member = tarfile.TarInfo(name)
                content = release.RUNNER_LAUNCHER if name == "bin/paws-runner" else b"synthetic reviewed release file"
                member.size = len(content)
                member.mode = 0o755 if name in release.BINARIES else 0o644
                archive.addfile(member, io.BytesIO(content))
        self.systemctl = FakeSystemctl()
        self.order = []
        self.syncs = []

    def tearDown(self):
        self.temporary.cleanup()

    def record(self, step, result=None):
        def call(*arguments, **options):
            self.order.append(step)
            return result
        return call

    def preinst(self, installed, incoming, action="upgrade"):
        """Run the package's preinst as dpkg does, from a folder of control files, with `installed` recorded."""
        host = self.root / "host"
        state = host / "var/lib/paws-runner-install"
        control = self.root / "control"
        state.mkdir(parents=True, exist_ok=True)
        control.mkdir(exist_ok=True)
        (control / "deb-control.py").write_text(PREINST_CONTROL.format(deb_control=str(pathlib.Path(sys.argv[1]).with_name("deb-control.py")), state=str(state)))
        (control / "preinst").write_text(load("deb-package").preinst(str(host)))
        (state / "release.json").unlink(missing_ok=True)
        if installed is not None:
            (state / "release.json").write_text(json.dumps({"status": "installed", "releaseKeyFingerprint": "key", **installed}))
            (state / "release.json").chmod(0o600)
        (control / "admission.json").write_text(json.dumps({"releaseKeyFingerprint": "key", **incoming}))
        return subprocess.run(["/bin/sh", str(control / "preinst"), action, "0.1.75"], env={"PATH": "/usr/bin:/bin", "LANG": "C"}, capture_output=True, timeout=30)

    def test_preinst_upgrades_a_signed_release_to_an_apt_package(self):
        result = self.preinst({"version": "0.1.82", "artifactSha256": "old"}, {"version": "0.1.83", "artifactSha256": "next", "releaseKeyFingerprint": "apt"})
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_preinst_refuses_an_older_package_before_dpkg_unpacks_it(self):
        result = self.preinst({"version": "0.1.75", "artifactSha256": "new"}, {"version": "0.1.73", "artifactSha256": "old"})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stderr.decode().strip(), "Release version must advance the installed version")

    def test_preinst_admits_the_same_artifact_and_a_newer_version_and_refuses_another_artifact_of_the_same_version(self):
        installed = {"version": "0.1.75", "artifactSha256": "same"}
        for incoming in (installed, {"version": "0.1.76", "artifactSha256": "next"}):
            result = self.preinst(installed, incoming)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertNotEqual(self.preinst(installed, {"version": "0.1.75", "artifactSha256": "other"}).returncode, 0)

    def test_preinst_checks_only_an_install_or_upgrade_with_a_recorded_release(self):
        older = {"version": "0.1.73", "artifactSha256": "old"}
        self.assertEqual(self.preinst({"version": "0.1.75", "artifactSha256": "new"}, older, "abort-upgrade").returncode, 0)
        self.assertEqual(self.preinst(None, older, "install").returncode, 0)

    def test_the_package_carries_what_preinst_needs_in_its_control_files(self):
        package = load("deb-package")
        manifest = {"version": "0.1.75", "platform": "linux-x64", "artifactSha256": "digest"}
        built = {}

        def verified(arguments, staging):
            for name in ("manifest.json", "manifest.sig", "release.pub"):
                (staging / name).write_text("x")
            return manifest, self.artifact, "fingerprint"

        def dpkg_deb(command, **options):
            control = pathlib.Path(command[-2]) / "DEBIAN"
            built.update({path.name: path.read_text() for path in control.iterdir()})
            pathlib.Path(command[-1]).write_bytes(b"deb")

        with mock.patch.object(package.release, "verify_release", verified), mock.patch.object(package.subprocess, "run", dpkg_deb):
            package.build(SimpleNamespace(output=str(self.root / "output")))
        self.assertEqual(built["preinst"], package.preinst())
        self.assertEqual(json.loads(built["admission.json"]), {"version": "0.1.75", "artifactSha256": "digest", "releaseKeyFingerprint": "fingerprint"})
        deploy = pathlib.Path(sys.argv[1]).parent
        for name in ("deb-control.py", "install.py", "release.py"):
            self.assertEqual(built[name], (deploy / name).read_text())
        self.assertEqual((built["prerm"], built["postinst"]), (package.prerm(), package.postinst()))
        self.assertIn("\nRecommends: prometheus-node-exporter\n", built["control"])
        self.assertNotIn("prometheus-node-exporter", built["control"].split("\nDepends: ")[1].split("\n")[0])

    def test_dpkg_reconfigure_runs_the_installed_deb_control_from_the_dpkg_info_folder(self):
        """dpkg-reconfigure runs prerm upgrade, preinst upgrade and postinst configure from /var/lib/dpkg/info,
        where dpkg keeps no control file with a dot in its name."""
        package = load("deb-package")
        host = self.root / "host"
        installed = host / "usr/lib/paws-runner-package"
        info = self.root / "info"
        for folder in (installed, host / "var/lib/paws-runner-install", info):
            folder.mkdir(parents=True)
        (host / "var/lib/paws-runner-install/release.json").write_text("{}")
        calls = self.root / "calls"
        (installed / "deb-control.py").write_text(f"import sys\nopen({str(calls)!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n")
        for script, arguments in ((package.prerm, ("upgrade", "0.1.76")), (package.preinst, ("upgrade", "0.1.76")), (package.postinst, ("configure", "0.1.76"))):
            path = info / f"paws-runner.{script.__name__}"
            path.write_text(script(str(host)))
            result = subprocess.run(["/bin/sh", str(path), *arguments], env={"PATH": "/usr/bin:/bin", "LANG": "C"}, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(calls.read_text().splitlines(), ["stop --next-version 0.1.76", "admit", "configure"])

    def switch(self, unpacked, destination, pointers, offline=False):
        self.order.append("switch")
        pending = self.base / ".current-pending"
        pending.symlink_to(destination)
        os.replace(pending, self.base / "current")

    def patches(self, prepare_agents):
        installer = self.installer
        stop = installer.stop_for_install
        return [
            mock.patch.object(self.deb, "write_apt_source", lambda: self.apt_source(str(self.root))),
            mock.patch.object(installer, "BASE", self.base),
            mock.patch.object(installer, "STATE", self.state),
            mock.patch.object(self.deb, "RESTART", self.state / "debian-services.json"),
            mock.patch.object(self.deb, "active_services", lambda: ["paws-runner.service"]),
            mock.patch.object(self.deb, "enabled_services", lambda: ["paws-runner.service"]),
            mock.patch.object(self.deb, "bind_node_exporter", lambda: None),
            mock.patch.object(self.deb, "configure_user_namespaces", lambda: None),
            mock.patch.object(self.deb, "configure_runtime_path", lambda: None),
            mock.patch.object(installer, "root_directory", lambda path, mode=0o755: path.mkdir(parents=True, exist_ok=True)),
            mock.patch.object(installer, "lock_install", lambda: os.open(self.state / "install.lock", os.O_RDWR | os.O_CREAT, 0o600)),
            mock.patch.object(installer, "lock_agents", lambda: os.open(self.state / "agents.lock", os.O_RDWR | os.O_CREAT, 0o600)),
            mock.patch.object(installer, "prerequisites", lambda: None),
            mock.patch.object(installer, "asset_target", lambda name: self.root / "etc/systemd/system" / name),
            mock.patch.object(installer.release, "verify_release", lambda arguments, root: ({"version": "1.2.3", "platform": "linux-x64", "artifactSha256": "0" * 64}, self.artifact, "key")),
            mock.patch.object(installer.release, "verify_mise", lambda content, platform: None),
            mock.patch.object(installer.release, "command", self.systemctl),
            mock.patch.object(installer, "sync_filesystem", lambda path: self.syncs.append(path) or self.order.append("sync")),
            mock.patch.object(installer, "prepare_agents", prepare_agents),
            mock.patch.object(installer, "stop_for_install", lambda: self.order.append("stop") or stop()),
            mock.patch.object(installer, "switch_release", self.switch),
            mock.patch.object(installer, "finish_agents", self.record("finish_agents", {})),
            mock.patch.object(installer, "configure_docker_access", self.record("docker", {"status": "absent"})),
            mock.patch.object(installer, "configure_agent_linger", self.record("linger", {"status": "enabled"})),
            mock.patch.object(installer.shutil, "rmtree", self.contained(installer.shutil.rmtree)),
            # Why: Python 3.14 also uses the patched shutil.rmtree to clean temporary directories.
            mock.patch.object(tempfile, "tempdir", str(self.root)),
        ]

    def contained(self, rmtree):
        """rmtree that refuses anything outside the temp root, so a missed patch can't reach the host's runner."""
        def remove(path, *arguments, **options):
            if not pathlib.Path(path).is_relative_to(self.root):
                raise AssertionError(f"removing {path} outside the test root")
            return rmtree(path, *arguments, **options)
        return remove

    def configure(self, prepare_agents):
        errors = io.StringIO()
        output = io.StringIO()
        with contextlib.ExitStack() as stack:
            for patch in self.patches(prepare_agents):
                stack.enter_context(patch)
            stack.enter_context(contextlib.redirect_stderr(errors))
            stack.enter_context(contextlib.redirect_stdout(output))
            try:
                self.deb.configure()
            finally:
                self.journal = [json.loads(line) for line in errors.getvalue().splitlines() if line.startswith('{"event": "runner_upgrade_phase"')]
        return json.loads(output.getvalue().strip().splitlines()[-1])

    def test_image_install_writes_the_release_and_enables_units_without_a_running_systemd(self):
        with contextlib.ExitStack() as stack:
            for patch in self.patches(self.record("agents")):
                stack.enter_context(patch)
            stack.enter_context(mock.patch.object(self.deb, "SYSTEMD_RUNTIME", self.root / "systemd"))
            stack.enter_context(mock.patch.object(self.installer, "RUNNER_CONFIG", self.root / "config.json"))
            stack.enter_context(mock.patch.dict(os.environ, {"PAWS_RUNNER_BUILD_IMAGE": "1"}))
            self.deb.configure()
        self.assertEqual((self.base / "current").resolve(), self.base / "releases/1.2.3")
        self.assertEqual(json.loads((self.state / "release.json").read_text())["status"], "installed")
        self.assertTrue((self.state / "image-installed").is_file())
        self.assertEqual(self.systemctl.calls, [("--root=/", "enable", "paws-runner-packages.path", "paws-runner-agents.path")])
        self.assertEqual(self.order, ["sync", "agents", "switch", "finish_agents"])

    def configured_sources(self, existing):
        sources = self.root / "etc/apt/sources.list.d"
        sources.mkdir(parents=True)
        for name, content in existing.items():
            (sources / name).write_bytes(content)
        self.configure(self.record("agents"))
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

    def test_image_install_adds_the_apt_source(self):
        with contextlib.ExitStack() as stack:
            for patch in self.patches(self.record("agents")):
                stack.enter_context(patch)
            stack.enter_context(mock.patch.object(self.deb, "SYSTEMD_RUNTIME", self.root / "systemd"))
            stack.enter_context(mock.patch.object(self.installer, "RUNNER_CONFIG", self.root / "config.json"))
            stack.enter_context(mock.patch.dict(os.environ, {"PAWS_RUNNER_BUILD_IMAGE": "1"}))
            self.deb.configure()
        self.assertEqual((self.root / "etc/apt/sources.list.d/paws.sources").read_text(), APT_SOURCE)

    def test_purge_removes_only_an_unchanged_apt_source_once_the_control_plane_is_gone(self):
        units = sorted(name for name in release.ASSETS if name.endswith((".service", ".socket", ".path")))
        source = self.root / "etc/apt/sources.list.d/paws.sources"
        script = self.root / "postrm"
        script.write_text(load("deb-package").postrm(units, str(self.root)))
        purge = lambda action="purge": subprocess.run(["/bin/sh", str(script), action], env={"PATH": "/usr/bin:/bin", "LANG": "C"}, capture_output=True, check=True, timeout=30)
        assert_apt_source_purge(self, self.root, source, purge, self.root / "usr/lib/paws/paws")

    @unittest.skipUnless(shutil.which("dpkg-deb"), "dpkg-deb is required to build the package")
    def test_the_built_package_ships_the_archive_keyring(self):
        package = load("deb-package")

        def verified(arguments, staging):
            (staging / "manifest.json").write_text("{}")
            return {"version": "0.1.75", "platform": "linux-x64", "artifactSha256": "digest"}, self.artifact, "fingerprint"

        with mock.patch.object(package.release, "verify_release", verified):
            destination = package.build(SimpleNamespace(output=str(self.root / "output")))
        assert_ships_keyring(self, destination, self.root / "extracted")

    def test_the_runner_stops_only_after_the_release_is_extracted_and_the_agents_are_prepared(self):
        def prepare_agents(artifact):
            self.assertTrue((self.base / "releases/1.2.3/src/runner-cli/main.ts").is_file())
            self.assertEqual((self.base / "releases/1.2.3/bin/paws-runner").read_bytes(), release.RUNNER_LAUNCHER)
            self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.2"))
            self.assertNotIn("stop", self.systemctl.verbs())
            self.order.append("prepare_agents")
            return {"agents": {}}
        installed = self.configure(prepare_agents)
        self.assertEqual(self.order, ["sync", "prepare_agents", "stop", "switch", "finish_agents", "docker", "linger"])
        self.assertEqual(self.syncs, [self.base / "releases/1.2.3"])
        self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.3"))
        verbs = self.systemctl.verbs()
        self.assertLess(verbs.index("stop"), verbs.index("start"))
        self.assertEqual(self.systemctl.calls[verbs.index("start")], ("start", "--", "paws-runner.service"))
        self.assertEqual(installed["pruned"], {"removed": []})
        self.assertEqual([line["phase"] for line in self.journal], ["verify", "extract", "agents", "stop-to-start", "prune"])
        self.assertTrue(all(isinstance(line["seconds"], float) for line in self.journal))
        self.assertFalse((self.state / "debian-services.json").exists())

    def test_the_agent_tools_folder_points_at_the_current_release_and_switches_with_it(self):
        agent_bin = self.base / "agent-bin"
        def prepare_agents(artifact):
            self.assertEqual(os.readlink(agent_bin), "current/agent-bin")
            self.assertEqual(agent_bin.resolve(), self.base / "releases/1.2.2/agent-bin")
            self.assertEqual(sorted(path.name for path in (self.base / "releases/1.2.3/agent-bin").iterdir()), ["gh"])
            self.assertEqual((self.base / "releases/1.2.3/agent-bin/gh").stat().st_mode & 0o7777, 0o755)
            return {"agents": {}}
        self.configure(prepare_agents)
        self.assertEqual(os.readlink(agent_bin), "current/agent-bin")
        self.assertEqual(agent_bin.resolve(), self.base / "releases/1.2.3/agent-bin")
        self.assertEqual((agent_bin / "gh").read_bytes(), b"synthetic reviewed release file")

    def test_an_agent_tools_folder_that_is_not_the_release_pointer_stops_the_upgrade(self):
        for make in (lambda path: path.symlink_to(self.root), lambda path: path.symlink_to("current/bin"), lambda path: path.mkdir()):
            with self.subTest():
                agent_bin = self.base / "agent-bin"
                make(agent_bin)
                self.systemctl.calls.clear()
                with self.assertRaisesRegex(ValueError, "Unsafe agent tools pointer"):
                    self.configure(lambda artifact: {"agents": {}})
                self.assertNotIn("stop", self.systemctl.verbs())
                self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.2"))
                agent_bin.rmdir() if agent_bin.is_dir() and not agent_bin.is_symlink() else agent_bin.unlink()

    def apply(self, run, sleep=lambda seconds: None):
        with contextlib.ExitStack() as stack:
            for patch in self.patches(lambda artifact: {"agents": {}}):
                stack.enter_context(patch)
            self.installer.apply_pending_configure(run, sleep)

    def applying(self, environments, during=lambda: None):
        def run(env):
            environments.append(env[self.installer.DOCKER_ACCESS_ENV])
            with mock.patch.dict(os.environ, env):
                self.configure(lambda artifact: during() or {"agents": {}})
        return run

    def test_configure_with_an_active_execution_finishes_and_applies_once_the_last_execution_ends(self):
        marker = self.state / "configure-pending.json"
        self.systemctl.active = b"paws-agent@01K00000000000000000000000.service loaded active running\n"
        with mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "grant"}):
            self.assertEqual(self.configure(lambda artifact: {"agents": {}}), {"installed": False, "pending": True})
        record = json.loads(marker.read_text())
        self.assertRegex(record.pop("id"), "^[0-9A-HJKMNP-TV-Z]{26}$")
        self.assertEqual(record, {"version": "1.2.3", "docker": "grant"})
        self.assertEqual(self.systemctl.calls[1:], [("daemon-reload",), ("enable", "--", "paws-runner-agents.path"), ("restart", "--", "paws-runner-agents.path"), ("start", "--no-block", "--", "paws-runner-agents.service")])
        self.assertEqual((self.root / "etc/systemd/system/paws-runner-agents.path").read_bytes(), b"synthetic reviewed release file")
        unit = pathlib.Path(sys.argv[1]).with_name("paws-runner-agents.path").read_text().splitlines()
        self.assertIn(f"PathChanged={self.installer.pending_configure()}", unit)
        self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.2"))
        environments = []
        def sleep(seconds):
            self.systemctl.active = b""
        self.apply(self.applying(environments), sleep)
        self.assertEqual(environments, ["grant"])
        self.assertFalse(marker.exists())
        self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.3"))

    def test_a_pending_configure_an_older_installer_wrote_is_applied(self):
        (self.state / "configure-pending.json").write_text(json.dumps({"docker": "deny"}))
        environments = []
        self.apply(self.applying(environments))
        self.assertEqual(environments, ["deny"])
        self.assertFalse((self.state / "configure-pending.json").exists())
        self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.3"))

    def test_a_newer_pending_configure_written_during_an_apply_survives_its_cleanup_and_applies_next(self):
        marker = self.state / "configure-pending.json"
        with contextlib.ExitStack() as stack:
            for patch in self.patches(None):
                stack.enter_context(patch)
            self.installer.defer_configure("grant", "1.2.3", b"unit")
        first = json.loads(marker.read_text())["id"]
        newer = []
        def during():
            if not newer:
                self.installer.defer_configure("deny", "1.2.4", b"unit")
                newer.append(json.loads(marker.read_text())["id"])
        environments = []
        def run(env):
            if not newer:
                self.assertEqual(env[self.installer.CONFIGURE_OPERATION_ENV], first)
                return self.applying(environments, during)(env)
            self.assertEqual((env[self.installer.CONFIGURE_OPERATION_ENV], json.loads(marker.read_text())["version"]), (newer[0], "1.2.4"))
            environments.append(env[self.installer.DOCKER_ACCESS_ENV])
        self.apply(run)
        self.assertEqual(environments, ["grant", "deny"])
        self.assertFalse(marker.exists())

    def test_a_configure_from_an_older_loop_claims_the_pending_record_only_for_its_docker_choice(self):
        with mock.patch.object(self.installer, "STATE", self.state):
            (self.state / "configure-pending.json").write_text(json.dumps({"id": "01K00000000000000000000001", "docker": "deny"}))
            older_loop = {self.installer.DOCKER_ACCESS_ENV: "grant"}
            self.assertEqual(self.installer.applying_configure(older_loop), "")
            self.assertEqual(self.installer.applying_configure({self.installer.DOCKER_ACCESS_ENV: "deny"}), "01K00000000000000000000001")
            self.assertEqual(self.installer.applying_configure({**older_loop, "DPKG_MAINTSCRIPT_NAME": "postinst"}), "01K00000000000000000000001")

    def test_an_interrupted_pending_configure_write_leaves_the_previous_record_whole(self):
        marker = self.state / "configure-pending.json"
        with contextlib.ExitStack() as stack:
            for patch in self.patches(None):
                stack.enter_context(patch)
            self.installer.defer_configure("grant", "1.2.3", b"unit")
            previous = marker.read_bytes()
            replace = os.replace
            def interrupted(source, target):
                if pathlib.Path(target) == marker:
                    raise KeyboardInterrupt
                replace(source, target)
            with mock.patch.object(self.installer.os, "replace", interrupted), self.assertRaises(KeyboardInterrupt):
                self.installer.defer_configure("deny", "1.2.4", b"unit")
            self.assertEqual(marker.read_bytes(), previous)
            self.assertEqual(self.installer.read_pending_configure()["docker"], "grant")
            self.installer.defer_configure("deny", "1.2.4", b"unit")
        self.assertEqual({key: value for key, value in json.loads(marker.read_text()).items() if key != "id"}, {"version": "1.2.4", "docker": "deny"})
        self.assertEqual(sorted(path.name for path in self.state.iterdir() if path.name.startswith(".paws-")), [])

    def test_an_execution_that_starts_before_the_stop_defers_configure_and_leaves_the_runner_running(self):
        def prepare_agents(artifact):
            self.systemctl.active = b"paws-agent@01K00000000000000000000000.service loaded active running\n"
            return {"agents": {}}
        with mock.patch.dict(os.environ, {"PAWS_RUNNER_DOCKER_ACCESS": "grant"}):
            self.assertEqual(self.configure(prepare_agents), {"installed": False, "pending": True})
        self.assertNotIn("stop", self.systemctl.verbs())
        self.assertEqual(self.systemctl.calls[-4:], [("daemon-reload",), ("enable", "--", "paws-runner-agents.path"), ("restart", "--", "paws-runner-agents.path"), ("start", "--no-block", "--", "paws-runner-agents.service")])
        self.assertEqual(json.loads((self.state / "configure-pending.json").read_text())["docker"], "grant")
        self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.2"))
        self.assertFalse((self.state / "release.json").exists())

    def test_a_failure_after_the_stop_starts_the_runner_again(self):
        def switch(unpacked, destination, pointers, offline=False):
            raise OSError("switch failed")
        with mock.patch.object(self, "switch", switch), self.assertRaisesRegex(OSError, "switch failed"):
            self.configure(lambda artifact: {"agents": {}})
        verbs = self.systemctl.verbs()
        self.assertLess(verbs.index("stop"), verbs.index("start"))
        self.assertEqual(self.systemctl.calls[-1], ("start", "--", "paws-runner.service"))

    def test_configure_without_an_active_execution_writes_no_marker(self):
        self.configure(lambda artifact: {"agents": {}})
        self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.3"))
        self.assertFalse((self.state / "configure-pending.json").exists())
        self.apply(lambda env: self.fail("nothing is pending"), lambda seconds: self.fail("nothing should wait"))

    def test_a_failing_agent_preparation_leaves_the_runner_running_on_its_release(self):
        def prepare_agents(artifact):
            raise self.installer.AgentInstallError("codex", "2.5.0", "bun install exited 1")
        with self.assertRaisesRegex(ValueError, "codex 2.5.0 was not installed"):
            self.configure(prepare_agents)
        self.assertNotIn("stop", self.systemctl.verbs())
        self.assertNotIn("start", self.systemctl.verbs())
        self.assertEqual(os.readlink(self.base / "current"), str(self.base / "releases/1.2.2"))
        self.assertFalse((self.state / "release.json").exists())
        self.assertEqual([line["phase"] for line in self.journal], ["verify", "extract"])

    def test_the_package_upgrade_step_checks_but_leaves_the_runner_running(self):
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps({"format": 1, "version": "1.2.2", "platform": "linux-x64", "bunVersion": release.BUN_VERSION, "artifactSha256": "0" * 64}))
        with mock.patch.object(self.deb, "ROOT", self.root), mock.patch.object(self.deb.installer.release, "parse_manifest", lambda content: json.loads(content)), mock.patch.object(self.deb, "RESTART", self.state / "debian-services.json"), mock.patch.object(self.deb, "active_services", lambda: ["paws-runner.service"]), mock.patch.object(self.installer, "write_atomic", lambda path, content, mode: path.write_bytes(content)), mock.patch.object(self.installer.release, "command", self.systemctl):
            self.deb.stop("1.2.3")
            self.assertEqual(self.systemctl.verbs(), ["list-units"])
            with self.assertRaisesRegex(ValueError, "downgrades"):
                self.deb.stop("1.2.1")
            self.systemctl.active = b"paws-agent@01K00000000000000000000000.service loaded active running\n"
            with self.assertRaisesRegex(ValueError, "Active agent executions"):
                self.deb.stop("1.2.3")
            self.systemctl.active = b""
            self.systemctl.calls.clear()
            self.deb.stop(None)
            self.assertIn(("stop", "--", "paws-runner.service"), self.systemctl.calls)

    def test_extraction_syncs_no_file_and_sync_filesystem_flushes_once(self):
        destination = self.root / "extracted"
        destination.mkdir()
        with mock.patch.object(os, "fsync", side_effect=AssertionError("fsync during extraction")) as fsync:
            self.installer.extract_verified(self.artifact, destination)
        self.assertEqual(fsync.call_count, 0)
        self.assertEqual((destination / "bin/paws-runner").read_bytes(), release.RUNNER_LAUNCHER)
        self.installer.sync_filesystem(destination)

    def tree(self, folder, versions, current):
        for version in versions:
            (folder / version / "bin").mkdir(parents=True)
            (folder / version / "bin/run").write_text(version)
        if current is not None:
            (folder / "current").symlink_to(current)

    def prune(self):
        with mock.patch.object(self.installer.shutil, "rmtree", self.contained(self.installer.shutil.rmtree)), mock.patch.object(self.installer.release, "command", self.systemctl), mock.patch.object(self.installer, "lock_agents", lambda: os.open(self.state / "agents.lock", os.O_RDWR | os.O_CREAT, 0o600)):
            return self.installer.prune(self.base)

    def test_pruning_keeps_the_current_and_previous_versions_and_skips_one_in_use(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "keep").write_text("not Paws")
        releases = self.base / "releases"
        self.tree(releases, ["1.0.0", "1.1.0", "1.2.3"], None)
        (releases / "1.0.0/link").symlink_to(outside)
        (releases / "0.9.0").symlink_to(outside)
        (self.base / "current").unlink()
        (self.base / "current").symlink_to(releases / "1.2.3")
        claude = self.base / "agents/claude"
        self.tree(claude, ["0.88.0", "0.90.0", "0.95.0", "0.99.1", "1.0.0"], "0.99.1")
        codex = self.base / "agents/codex"
        self.tree(codex, ["2.1.1", "2.5.0"], "2.5.0")
        (self.base / "agents/grok").symlink_to(outside)
        holder = os.open(claude / "0.88.0", os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, holder)
        fcntl.flock(holder, fcntl.LOCK_SH)
        result = self.prune()
        self.assertEqual(sorted(result["removed"]), sorted(str(path) for path in (releases / "1.0.0", releases / "1.1.0", claude / "0.90.0")))
        self.assertEqual(sorted(path.name for path in releases.iterdir()), ["0.9.0", "1.2.2", "1.2.3"])
        self.assertEqual(sorted(path.name for path in claude.iterdir()), ["0.88.0", "0.95.0", "0.99.1", "1.0.0", "current"])
        self.assertEqual(sorted(path.name for path in codex.iterdir()), ["2.1.1", "2.5.0", "current"])
        self.assertEqual((outside / "keep").read_text(), "not Paws")
        self.assertEqual(self.systemctl.verbs(), ["list-units"])

    def test_pruning_removes_nothing_while_an_execution_runs_or_when_its_state_is_unreadable(self):
        claude = self.base / "agents/claude"
        self.tree(claude, ["0.88.0", "0.90.0", "0.99.1"], "0.99.1")
        self.systemctl.active = b"paws-check@01K00000000000000000000000.service loaded active running\n"
        self.assertEqual(self.prune(), {"skipped": "an execution is running"})
        self.systemctl.active = b""
        self.systemctl.broken = True
        self.assertEqual(self.prune(), {"skipped": "the execution state is unreadable"})
        self.assertEqual(sorted(path.name for path in claude.iterdir()), ["0.88.0", "0.90.0", "0.99.1", "current"])
        self.assertEqual(sorted(path.name for path in (self.base / "releases").iterdir()), ["1.2.2"])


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
        self.assertEqual(self.installer.asset_target("paws-runner.polkit"), pathlib.Path("/etc/polkit-1/rules.d/50-paws-runner.rules"))
        self.assertEqual(self.installer.asset_target("paws-agent@.service"), pathlib.Path("/etc/systemd/system/paws-agent@.service"))
        rule = (self.assets / "paws-runner.polkit").read_text()
        for needed in ('"org.freedesktop.systemd1.manage-units"', 'subject.user !== "paws-runner"', 'verb === "start" || verb === "stop"', "^paws-agent@[0-7][0-9A-HJKMNP-TV-Z]{25}\\.service$"):
            self.assertIn(needed, rule)

    def test_tmpfiles_makes_the_agent_environment_directory(self):
        lines = (self.assets / "paws-runner.tmpfiles").read_text().splitlines()
        self.assertIn("d /run/paws-runner/agent 2750 paws-runner paws-agent -", lines)
        self.assertLess(lines.index("d /run/paws-runner 0755 root root -"), lines.index("d /run/paws-runner/agent 2750 paws-runner paws-agent -"))

    def test_the_agent_unit_takes_its_launch_from_the_runner(self):
        unit = self.unit("paws-agent@.service")
        self.assertEqual(unit["EnvironmentFile"], ["/run/paws-runner/agent/%i.env"])
        self.assertEqual(unit["ExecStart"], ["/opt/paws-runner/bin/paws-runner runner worker --execution-id %i $PAWS_RESUME"])
        self.assertEqual(unit["StandardOutput"], ["append:/run/paws-runner/agent/%i.log"])
        self.assertEqual(unit["StandardError"], unit["StandardOutput"])
        self.assertEqual(unit["UMask"], ["0007"])
        self.assertEqual(unit["User"], ["paws-agent"])
        self.assertEqual(unit["KillMode"], ["control-group"])
        self.assertIn("PAWS_AGENT_USER=paws-agent", unit["Environment"])
        self.assertNotIn("StateDirectory", unit)
        self.assertNotIn("StateDirectoryMode", unit)
        self.assertIn("-/run/paws-runner/agent", self.unit("paws-runner.service")["ReadWritePaths"])

    def test_runner_creates_a_private_credential_store_on_every_start(self):
        unit = self.unit("paws-runner.service")
        self.assertEqual(unit["User"], ["paws-runner"])
        self.assertEqual(unit["RuntimeDirectory"], ["paws-runner/credentials"])
        self.assertEqual(unit["RuntimeDirectoryMode"], ["0700"])
        self.assertEqual(unit["RuntimeDirectoryPreserve"], ["no"])


class AgentUserDefault(unittest.TestCase):
    def setUp(self):
        self.installer = load("install")
        self.temporary = tempfile.TemporaryDirectory()
        self.config = pathlib.Path(self.temporary.name) / "config.json"
        patch = mock.patch.object(self.installer, "root_directory", lambda path, mode=0o755: None)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self.temporary.cleanup)

    def write(self, content):
        self.config.write_text(content)
        self.config.chmod(0o640)

    def test_a_fresh_install_writes_no_config_and_the_runner_defaults_to_paws_agent(self):
        self.assertFalse(self.installer.default_agent_user(self.config))
        self.assertFalse(self.config.exists())

    def test_an_upgrade_keeps_an_explicit_runner(self):
        self.write('{"concurrency": 2, "agentUser": "runner"}')
        self.assertFalse(self.installer.default_agent_user(self.config))
        self.assertEqual(self.config.read_text(), '{"concurrency": 2, "agentUser": "runner"}')

    def test_an_upgrade_without_the_key_adds_paws_agent_and_keeps_the_rest(self):
        self.write('{"controlPlaneUrl": "https://paws.example", "concurrency": 3}')
        before = self.config.stat()
        self.assertTrue(self.installer.default_agent_user(self.config))
        self.assertEqual(json.loads(self.config.read_text()), {"controlPlaneUrl": "https://paws.example", "concurrency": 3, "agentUser": "paws-agent"})
        after = self.config.stat()
        self.assertEqual((after.st_uid, after.st_gid, after.st_mode & 0o7777), (before.st_uid, before.st_gid, 0o640))
        self.assertFalse(self.installer.default_agent_user(self.config))

    def test_an_unreadable_config_is_left_for_the_runner_to_report(self):
        self.write("{not json")
        self.assertFalse(self.installer.default_agent_user(self.config))
        self.assertEqual(self.config.read_text(), "{not json")
        self.config.unlink()
        self.config.symlink_to(self.config.with_name("elsewhere.json"))
        self.config.with_name("elsewhere.json").write_text("{}")
        self.assertFalse(self.installer.default_agent_user(self.config))
        self.assertEqual(self.config.with_name("elsewhere.json").read_text(), "{}")


AGENT_HOME_FOLDERS = (".codex", ".claude", ".grok", ".bun/bin", ".config/opencode", ".local/share/opencode", ".cache/opencode", "work/acme-app", ".paws-skills/versions", ".paws-accounts/01JBINDINGA000000000000000/.codex")
AGENT_HOME_FILES = (".codex/auth.json", ".claude.json", ".config/opencode/opencode.json", "work/acme-app/README.md", ".paws-accounts/01JBINDINGA000000000000000/account.json", ".paws-accounts/01JBINDINGA000000000000000/.codex/auth.json")


def agent_home_fixture(home):
    """An agent home as an earlier install left it: paws-runner:paws-agent, files 0660, directories 2770 where the host allows setgid."""
    for name in AGENT_HOME_FOLDERS:
        (home / name).mkdir(parents=True)
    for name in AGENT_HOME_FILES:
        (home / name).write_text("{}")
        (home / name).chmod(0o660)
    for path in [home, *home.rglob("*")]:
        if path.is_dir():
            with contextlib.suppress(PermissionError):
                path.chmod(0o2770)
            if path.stat().st_mode & 0o2000 == 0:
                path.chmod(0o770)


class AgentStateHandover(unittest.TestCase):
    RUNNER, AGENT, AGENT_GROUP = 60980, 60978, 60979
    HANDED_OVER = (".codex", ".codex/auth.json", ".claude", ".claude.json", ".grok", ".bun", ".bun/bin", ".config/opencode/opencode.json", ".local/share/opencode", ".cache/opencode", ".paws-accounts/01JBINDINGA000000000000000/.codex/auth.json")
    KEPT = ("work", "work/acme-app/README.md", ".paws-skills/versions", ".paws-accounts", ".paws-accounts/01JBINDINGA000000000000000", ".paws-accounts/01JBINDINGA000000000000000/account.json")

    def setUp(self):
        self.installer = load("install")
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = pathlib.Path(self.temporary.name)
        self.home = self.root / "agent"
        agent_home_fixture(self.home)
        self.modes = {path: stat.S_IMODE(path.lstat().st_mode) for path in [self.home, *self.home.rglob("*")]}
        # Why: Ownership is simulated: every entry starts as paws-runner:paws-agent, as `adopt_tree` leaves it.
        self.owners = {}

    def lstat(self, path):
        info = os.lstat(path)
        uid, gid = self.owners.get(pathlib.Path(path), (self.RUNNER, self.AGENT_GROUP))
        return SimpleNamespace(st_mode=info.st_mode, st_uid=uid, st_gid=gid)

    def install(self, agent_user):
        """What switch_release does to the agent home: adopt it for paws-runner, then hand agent state over."""
        config = self.root / "config.json"
        config.write_text(json.dumps({"agentUser": agent_user}))
        chmods = []
        state = self.installer.agent_state_to_hand_over(self.home, config)
        with mock.patch.object(self.installer.os, "lchown", lambda path, uid, gid: self.owners.__setitem__(pathlib.Path(path), (uid, gid))), mock.patch.object(self.installer.os, "chmod", lambda path, mode: chmods.append(pathlib.Path(path))):
            self.installer.adopt_tree(self.home, self.RUNNER, self.AGENT_GROUP, 0o2770, self.installer.group_shared, state)
            changed = self.installer.hand_over_agent_state(state, self.AGENT, self.AGENT, self.lstat, lambda path, uid, gid: self.owners.__setitem__(pathlib.Path(path), (uid, gid)))
        return changed, chmods

    def owner(self, name):
        return self.owners.get(self.home / name, (self.RUNNER, self.AGENT_GROUP))

    def test_paws_agent_gets_its_state_with_modes_kept_and_a_second_run_changes_nothing(self):
        changed, chmods = self.install("paws-agent")
        self.assertGreater(changed, len(self.HANDED_OVER))
        for name in self.HANDED_OVER:
            self.assertEqual(self.owner(name), (self.AGENT, self.AGENT), name)
            self.assertNotIn(self.home / name, chmods, name)
        for name in self.KEPT:
            self.assertEqual(self.owner(name), (self.RUNNER, self.AGENT_GROUP), name)
        self.assertEqual({path: stat.S_IMODE(path.lstat().st_mode) for path in self.modes}, self.modes)
        handed = dict(self.owners)
        changed, chmods = self.install("paws-agent")
        self.assertEqual(changed, 0)
        self.assertEqual(self.owners, handed)
        self.assertFalse({self.home / name for name in self.HANDED_OVER} & set(chmods))

    def test_runner_leaves_ownership_as_it_is(self):
        changed, _ = self.install("runner")
        self.assertEqual(changed, 0)
        self.assertEqual(set(self.owners.values()), {(self.RUNNER, self.AGENT_GROUP)})

    def test_a_missing_config_reads_as_paws_agent_and_an_unreadable_one_hands_nothing_over(self):
        self.assertIn(self.home / ".codex", self.installer.agent_state_to_hand_over(self.home, self.root / "missing.json"))
        (self.root / "broken.json").write_text("{not json")
        self.assertEqual(self.installer.agent_state_to_hand_over(self.home, self.root / "broken.json"), frozenset())


class AgentStateHandoverAsAgent(unittest.TestCase):
    """A real handover: needs root to chown, so it skips elsewhere, like the setgid tests."""

    AGENT, OTHER = 65534, 65533

    @unittest.skipUnless(sys.platform == "linux" and os.geteuid() == 0, "chown to another user needs root")
    def test_the_agent_user_can_chmod_its_handed_over_state(self):
        installer = load("install")
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            root.chmod(0o755)
            home = root / "agent"
            agent_home_fixture(home)
            for path in [home, *home.rglob("*")]:
                os.lchown(path, self.OTHER, self.AGENT)
            auth = home / ".codex/auth.json"
            self.assertNotEqual(self.chmod_as_agent(auth), 0)
            config = root / "config.json"
            config.write_text('{"agentUser": "paws-agent"}')
            modes = {path: stat.S_IMODE(path.lstat().st_mode) for path in home.rglob("*")}
            installer.hand_over_agent_state(installer.agent_state_to_hand_over(home, config), self.AGENT, self.AGENT)
            self.assertEqual({path: stat.S_IMODE(path.lstat().st_mode) for path in home.rglob("*")}, modes)
            self.assertEqual((home / "work").stat().st_uid, self.OTHER)
            self.assertEqual(self.chmod_as_agent(auth), 0)
            self.assertEqual(stat.S_IMODE(auth.stat().st_mode), 0o600)

    def chmod_as_agent(self, path):
        child = os.fork()
        if child == 0:
            try:
                os.setgroups([])
                os.setgid(self.AGENT)
                os.setuid(self.AGENT)
                os.chmod(path, 0o600)
                os._exit(0)
            except OSError:
                os._exit(1)
        return os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])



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


class NodeExporter(unittest.TestCase):
    DEFAULT = b'# Set the command-line arguments to pass to the server.\n# Due to shell escaping, to pass backslashes for regexes, you need to double\n# them (\\\\d for \\d).\nARGS=""\n'

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="paws-node-exporter-")
        self.root = pathlib.Path(self.temporary.name)
        self.defaults = self.root / "etc/default/prometheus-node-exporter"
        self.defaults.parent.mkdir(parents=True)
        unit = self.root / "lib/systemd/system/prometheus-node-exporter.service"
        unit.parent.mkdir(parents=True)
        unit.write_text("[Service]\n")
        self.calls = []

    def tearDown(self):
        self.temporary.cleanup()

    def bind(self):
        with contextlib.redirect_stderr(io.StringIO()) as journal:
            event = load("deb-control").bind_node_exporter(self.root, lambda arguments: self.calls.append(arguments), lambda: {"100.101.102.103"})
        return event, journal.getvalue()

    def assertBound(self, expected, previous):
        event, journal = self.bind()
        self.assertEqual(self.defaults.read_bytes(), expected)
        self.assertEqual(self.calls, [["/usr/bin/systemctl", "restart", "--", "prometheus-node-exporter.service"]])
        self.assertEqual(event, {"event": "node_exporter_bound", "address": "127.0.0.1:9100", "previous": previous})
        self.assertEqual(json.loads(journal), event)

    def test_a_missing_file_gets_the_loopback_address(self):
        self.assertBound(b'ARGS="--web.listen-address=127.0.0.1:9100"\n', "missing")

    def test_a_file_without_args_keeps_its_lines_and_gets_the_loopback_address(self):
        self.defaults.write_bytes(b"# comment\nOTHER=1")
        self.assertBound(b'# comment\nOTHER=1\nARGS="--web.listen-address=127.0.0.1:9100"\n', "missing")

    def test_the_distro_default_args_are_rewritten_in_place(self):
        self.defaults.write_bytes(self.DEFAULT)
        self.defaults.chmod(0o640)
        self.assertBound(self.DEFAULT.replace(b'ARGS=""', b'ARGS="--web.listen-address=127.0.0.1:9100"'), "default")
        self.assertEqual(stat.S_IMODE(self.defaults.stat().st_mode), 0o640)

    def test_the_hand_installed_tailscale_address_is_rewritten(self):
        for line in (b'ARGS="--web.listen-address=100.101.102.103:9100"\n', b"  ARGS = '--web.listen-address=100.101.102.103:9100'\n"):
            self.calls.clear()
            self.defaults.write_bytes(b"# hand install\n" + line)
            self.assertBound(b'# hand install\nARGS="--web.listen-address=127.0.0.1:9100"\n', "tailscale")

    def test_custom_args_are_left_byte_for_byte(self):
        for content in (
            b'ARGS="--web.listen-address=100.64.0.9:9100"\n',
            b'ARGS="--web.listen-address=100.101.102.103:9200"\n',
            b'ARGS="--web.listen-address=127.0.0.1:9100"\n',
            b'ARGS="--collector.systemd"\r\n# trailing',
            b'ARGS=""\nARGS="--collector.systemd"\n',
        ):
            self.defaults.write_bytes(content)
            self.assertEqual(self.bind(), (None, ""))
            self.assertEqual(self.defaults.read_bytes(), content)
        self.assertEqual(self.calls, [])

    def test_nothing_changes_when_the_exporter_is_not_installed(self):
        (self.root / "lib/systemd/system/prometheus-node-exporter.service").unlink()
        self.assertEqual(self.bind(), (None, ""))
        self.assertFalse(self.defaults.exists())
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0], *sys.argv[2:]], verbosity=2)
