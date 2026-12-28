import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(new URL("../.github/workflows/runner-release.yml", import.meta.url), "utf8"),
);

test("runner package builds run only for published releases, and publication waits for both architectures", () => {
  expect(workflow.on.release).toEqual({ types: ["published"] });
  expect(workflow.on.schedule).toBeUndefined();
  expect(workflow.on.workflow_dispatch.inputs.resign_only.default).toBe(false);
  expect(workflow.jobs.build.if).toContain("inputs.dry_run && !inputs.resign_only");
  expect(workflow.jobs["publish-apt"].if).toContain(
    "inputs.resign_only && !inputs.dry_run && startsWith(github.ref, 'refs/tags/v')",
  );
  expect(workflow.jobs["publish-apt"].environment).toBe("release");
  expect(workflow.jobs["publish-apt"].permissions).toEqual({ contents: "read", actions: "read" });
  expect(workflow.jobs.build.strategy.matrix.include).toEqual([
    { architecture: "amd64", platform: "linux-x64", runner: "ubuntu-24.04" },
    { architecture: "arm64", platform: "linux-arm64", runner: "ubuntu-24.04-arm" },
  ]);
  expect(workflow.jobs.publish.needs).toEqual(["build", "compatibility"]);
  expect(workflow.permissions).toEqual({});
  expect(workflow.jobs.publish.permissions).toEqual({ contents: "write" });
});

test("the release builds the runner image from the amd64 package and only pushes published versions", () => {
  const job = workflow.jobs["runner-vm-image"];
  expect(job.needs).toBe("build");
  expect(job.permissions).toEqual({ contents: "read", packages: "write" });
  expect(job.steps).toContainEqual(
    expect.objectContaining({ with: expect.objectContaining({ name: "paws-runner-amd64" }) }),
  );
  expect(job.steps.at(-2).run).toContain("docker build --platform linux/amd64");
  expect(job.steps.at(-2).run).toContain("ghcr.io/pmdroid/paws-runner-vm:$version");
  expect(job.steps.at(-1).if).toBe("github.event_name == 'release'");
  const dockerfile = readFileSync(
    new URL("../deploy/runner-vm/Dockerfile", import.meta.url),
    "utf8",
  );
  expect(dockerfile).toMatch(/^FROM ghcr\.io\/boldsoftware\/exeuntu26@sha256:[a-f0-9]{64}$/m);
  expect(dockerfile).not.toMatch(/tailscale|auth[-_ ]?key|token|\bconfig\.json\b/i);
  expect(dockerfile).toContain("/etc/ssh/ssh_host_*");
});

test("the actual release-version step accepts numeric release tags and rejects executable or unsupported input", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-release-tags-"));
  const step = workflow.jobs.build.steps.find(
    (value: { name?: string }) => value.name === "Validate release version",
  );
  try {
    for (const [index, tag] of [
      "v1.2.3",
      "2.0.0",
      "v1.2.3-rc.1",
      "v01.2.3",
      "v1.2.3\nOTHER=value",
      `v1.2.3$(touch ${join(root, "injected")})`,
    ].entries()) {
      const output = join(root, `${index}.env`);
      const command = Bun.spawn(["/bin/bash", "-e", "-o", "pipefail", "-c", step.run], {
        env: { PATH: "/usr/bin:/bin", RELEASE_TAG: tag, GITHUB_ENV: output },
        stdout: "ignore",
        stderr: "ignore",
      });
      const code = await command.exited;
      if (index < 2) {
        expect(code).toBe(0);
        expect(readFileSync(output, "utf8")).toBe(`RUNNER_VERSION=${tag.replace(/^v/, "")}\n`);
      } else {
        expect(code).not.toBe(0);
        expect(Bun.file(output).size).toBe(0);
      }
    }
    expect(await Bun.file(join(root, "injected")).exists()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the runner package pins mise for both architectures and a wrong checksum fails the build", async () => {
  const release = new URL("../deploy/linux/release.py", import.meta.url).pathname;
  const script = `
import importlib.util, io, json, sys
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
class Response(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *_): return False
requested = []
def opener(url, timeout):
    requested.append(url)
    return Response(b"tampered mise")
rejected = {}
for name in ("linux-x64", "linux-arm64"):
    try:
        release.download_mise(name, opener)
        rejected[name] = None
    except ValueError as error:
        rejected[name] = str(error)
print(json.dumps({"version": release.MISE_VERSION, "digests": release.MISE_SHA256, "required": "bin/mise" in release.REQUIRED, "requested": requested, "rejected": rejected}))
`;
  const child = Bun.spawn(["python3", "-I", "-B", "-c", script, release], {
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.version).toMatch(/^\d{4}\.\d{1,2}\.\d{1,4}$/);
  expect(Object.keys(result.digests).sort()).toEqual(["linux-arm64", "linux-x64"]);
  for (const digest of Object.values(result.digests)) expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(result.required).toBe(true);
  expect(result.requested).toEqual(
    ["linux-x64", "linux-arm64"].map(
      (name) =>
        `https://github.com/jdx/mise/releases/download/v${result.version}/mise-v${result.version}-${name}`,
    ),
  );
  expect(result.rejected).toEqual({
    "linux-x64": `mise ${result.version} linux-x64 checksum mismatch`,
    "linux-arm64": `mise ${result.version} linux-arm64 checksum mismatch`,
  });
});

test("the runner package pins gh for both architectures, refuses a wrong checksum and keeps only bin/gh", async () => {
  const release = new URL("../deploy/linux/release.py", import.meta.url).pathname;
  const script = `
import hashlib, importlib.util, io, json, sys, tarfile
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
class Response(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *_): return False
def tarball(name):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as archive:
        for path, content in ((f"gh_{release.GH_VERSION}_{name}/bin/gh", b"\\x7fELFfake gh"), (f"gh_{release.GH_VERSION}_{name}/LICENSE", b"license")):
            member = tarfile.TarInfo(path)
            member.size = len(content)
            member.mode = 0o755
            archive.addfile(member, io.BytesIO(content))
    return stream.getvalue()
pinned = dict(release.GH_SHA256)
requested = []
results = {}
for platform_name, name in release.GH_PLATFORM.items():
    content = tarball(name)
    def opener(url, timeout):
        requested.append(url)
        return Response(content)
    try:
        release.download_gh(platform_name, opener)
        results[platform_name] = {"wrong": None}
    except ValueError as error:
        results[platform_name] = {"wrong": str(error)}
    # The same fake bytes, pinned: they pass, and only bin/gh comes back.
    release.GH_SHA256[name] = hashlib.sha256(content).hexdigest()
    results[platform_name]["right"] = release.download_gh(platform_name, opener).decode()
    release.GH_SHA256[name] = pinned[name]
print(json.dumps({"version": release.GH_VERSION, "digests": pinned, "required": "agent-bin/gh" in release.REQUIRED, "requested": requested, "results": results}))
`;
  const child = Bun.spawn(["python3", "-I", "-B", "-c", script, release], {
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(Object.keys(result.digests).sort()).toEqual(["linux_amd64", "linux_arm64"]);
  for (const digest of Object.values(result.digests)) expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(result.required).toBe(true);
  const url = (name: string) =>
    `https://github.com/cli/cli/releases/download/v${result.version}/gh_${result.version}_${name}.tar.gz`;
  expect(result.requested).toEqual([
    url("linux_amd64"),
    url("linux_amd64"),
    url("linux_arm64"),
    url("linux_arm64"),
  ]);
  expect(result.results).toEqual({
    "linux-x64": {
      wrong: `gh ${result.version} linux_amd64 checksum mismatch`,
      right: "\x7fELFfake gh",
    },
    "linux-arm64": {
      wrong: `gh ${result.version} linux_arm64 checksum mismatch`,
      right: "\x7fELFfake gh",
    },
  });
});

test("the runner package pins Rulecheck for both architectures, refuses a wrong checksum and checks the mise pin", async () => {
  const release = new URL("../deploy/linux/release.py", import.meta.url).pathname;
  const script = `
import hashlib, importlib.util, io, json, sys, tarfile
spec = importlib.util.spec_from_file_location("release", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
class Response(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *_): return False
def tarball(target):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as archive:
        for name in ("rulecheck", "rulecheck-evaluator", "README.md"):
            content = name.encode()
            member = tarfile.TarInfo(f"rulecheck-{release.RULECHECK_VERSION}-{target}/{'bin/' if name != 'README.md' else ''}{name}")
            member.size = len(content)
            member.mode = 0o755
            archive.addfile(member, io.BytesIO(content))
    return stream.getvalue()
pinned = dict(release.RULECHECK_SHA256)
requested = []
results = {}
for platform_name, target in release.RULECHECK_TARGET.items():
    content = tarball(target)
    def opener(url, timeout):
        requested.append(url)
        return Response(content)
    try:
        release.download_rulecheck(platform_name, opener)
        results[platform_name] = {"wrong": None}
    except ValueError as error:
        results[platform_name] = {"wrong": str(error)}
    release.RULECHECK_SHA256[target] = hashlib.sha256(content).hexdigest()
    results[platform_name]["right"] = {name: value.decode() for name, value in release.download_rulecheck(platform_name, opener).items()}
    release.RULECHECK_SHA256[target] = pinned[target]
pins = {}
for text in (open(sys.argv[2]).read(), '"github:pmdroid/rulecheck" = "rust-v0.0.1"', ""):
    try:
        release.check_rulecheck_pin(text)
        pins[len(pins)] = None
    except ValueError as error:
        pins[len(pins)] = str(error)
print(json.dumps({"version": release.RULECHECK_VERSION, "digests": pinned, "required": sorted(name for name in release.REQUIRED if "rulecheck" in name), "binaries": sorted(name for name in release.BINARIES if "rulecheck" in name), "requested": requested, "results": results, "pins": pins}))
`;
  const mise = new URL("../mise.toml", import.meta.url).pathname;
  const child = Bun.spawn(["python3", "-I", "-B", "-c", script, release, mise], {
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const result = JSON.parse(stdout);
  for (const digest of Object.values(result.digests)) expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(result.required).toEqual(["bin/rulecheck", "bin/rulecheck-evaluator"]);
  expect(result.binaries).toEqual(["bin/rulecheck", "bin/rulecheck-evaluator"]);
  const url = (target: string) =>
    `https://github.com/pmdroid/rulecheck/releases/download/rust-v${result.version}/rulecheck-${result.version}-${target}.tar.gz`;
  expect(result.requested).toEqual([
    url("x86_64-unknown-linux-gnu"),
    url("x86_64-unknown-linux-gnu"),
    url("aarch64-unknown-linux-gnu"),
    url("aarch64-unknown-linux-gnu"),
  ]);
  const binaries = { rulecheck: "rulecheck", "rulecheck-evaluator": "rulecheck-evaluator" };
  expect(result.results).toEqual({
    "linux-x64": {
      wrong: `Rulecheck ${result.version} x86_64-unknown-linux-gnu checksum mismatch`,
      right: binaries,
    },
    "linux-arm64": {
      wrong: `Rulecheck ${result.version} aarch64-unknown-linux-gnu checksum mismatch`,
      right: binaries,
    },
  });
  expect(result.pins).toEqual({
    0: null,
    1: `deploy/linux/release.py bundles Rulecheck ${result.version} but mise.toml pins 0.0.1`,
    2: `deploy/linux/release.py bundles Rulecheck ${result.version} but mise.toml pins None`,
  });
});

test("a packed runner artifact has no coding agent, musl package, devDependency or file that only the server needs, and keeps every required file", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-pack-"));
  const deploy = new URL("../deploy/linux/", import.meta.url).pathname;
  const script = `
import argparse, importlib.util, json, pathlib, platform, sys, tarfile
from types import SimpleNamespace
from unittest import mock
spec = importlib.util.spec_from_file_location("packager", sys.argv[1] + "package.py")
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)
packager.RUNNER_PLUGINS = ("example",)
packager.RUNNER_DEPENDENCIES = ("left-pad", "shared")
release = packager.release
root = pathlib.Path(sys.argv[2])
source = root / "source"
modules = root / "production" / "node_modules"
def write(path, content=b"synthetic"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
for name in release.REQUIRED:
    write(source / name.removeprefix("app/"))
write(source / "mise.toml", open(sys.argv[1] + "../../mise.toml", "rb").read())
root_manifest = json.load(open(sys.argv[3]))
development = root_manifest["devDependencies"]
agents = ["@agentclientprotocol/claude-agent-acp", "@agentclientprotocol/codex-acp", "@opencode/cli"]
write(source / "package.json", json.dumps({"dependencies": {"left-pad": "1", "shared": "1", "server-only": "1"}, "devDependencies": development}).encode())
# Agent packages and what only they need stay out; a dependency the runner also needs stays in.
for package in agents:
    write(modules / package / "package.json", json.dumps({"dependencies": {"agent-only": "1", "shared": "1"}}).encode())
    write(modules / package / "dist/index.js")
write(modules / "agent-only/index.js")
write(modules / "shared/index.js")
write(modules / "server-only/index.js")
arch = release.ARCHITECTURE[0]
for name in development:
    write(modules / name / "package.json", b"{}")
for name in (f"@anthropic-ai/claude-agent-sdk-linux-{arch}-musl", f"@oxlint/binding-linux-{arch}-musl", f"lightningcss-linux-{arch}-musl", "left-pad/node_modules/helper-linux-musl"):
    write(modules / name / "index.js")
write(modules / "left-pad/index.js")
for name in ("src/dashboard/index.ts", "src/dashboard/src/client/main.ts", "src/dashboard/dist/index.html", "src/dashboards/keep.ts", "src/db/drizzle-pg/0000_first.sql", "src/db/migrate.ts", "packages/plugin-example/src/plugin.ts", "packages/plugin-example/dist/plugin.js", "packages/plugin-github/src/index.ts"):
    write(source / name)
write(root / "bun")
installs = []
downloads = []
def install(bun, checkout, workspace):
    installs.append(str(checkout))
    return modules
with mock.patch.object(packager, "check_imports") as imports, mock.patch.object(packager.subprocess, "run", return_value=SimpleNamespace(stdout=b"1.4.4\\n")), mock.patch.object(packager, "install_production", side_effect=install), mock.patch.object(release, "download_mise", return_value=b"\\x7fELFmise"), mock.patch.object(release, "download_gh", side_effect=lambda name: downloads.append(name) or b"\\x7fELFgh"), mock.patch.object(release, "download_rulecheck", return_value={"rulecheck": b"\\x7fELFrc", "rulecheck-evaluator": b"\\x7fELFev"}):
    packager.pack(argparse.Namespace(source=source, bun=root / "bun", version="1.2.3", platform={"x86_64": "linux-x64", "aarch64": "linux-arm64"}[platform.machine()], output=root / "package", mise=None, gh=None))
archive = tarfile.open(root / "package" / "artifact.tar")
members = sorted(archive.getnames())
gh = archive.getmember("agent-bin/gh")
print(json.dumps({"gh": {"mode": gh.mode, "uid": gh.uid, "content": archive.extractfile(gh).read().decode(), "downloads": downloads}, "members": members, "vmHost": {member.name: member.mode for member in archive.getmembers() if member.name.startswith("deploy/issue-vm/")}, "vmHostAssets": sorted(release.VM_HOST_ASSETS), "required": sorted(release.REQUIRED), "development": sorted(development), "agents": sorted(agents), "installs": installs, "checked": [str(call.args[0]) for call in imports.call_args_list], "source": str(source.resolve())}))
`;
  try {
    const child = Bun.spawn(
      [
        "python3",
        "-I",
        "-B",
        "-c",
        script,
        deploy,
        root,
        new URL("../package.json", import.meta.url).pathname,
      ],
      { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const result: {
      gh: { mode: number; uid: number; content: string; downloads: string[] };
      members: string[];
      vmHost: Record<string, number>;
      vmHostAssets: string[];
      required: string[];
      development: string[];
      agents: string[];
      installs: string[];
      checked: string[];
      source: string;
    } = JSON.parse(stdout);
    expect(result.installs).toEqual([result.source]);
    expect(result.checked).toEqual([join(root, "package", "artifact.tar")]);
    expect(result.members.filter((name) => name.startsWith("agent-bin/"))).toEqual([
      "agent-bin/gh",
    ]);
    expect(result.members).toContain("bin/rulecheck");
    expect(result.members).toContain("bin/rulecheck-evaluator");
    expect(result.gh).toEqual({
      mode: 0o755,
      uid: 0,
      content: "\x7fELFgh",
      downloads: [process.arch === "arm64" ? "linux-arm64" : "linux-x64"],
    });
    expect(result.development).toContain("typescript");
    for (const name of result.required) expect(result.members).toContain(name);
    expect(Object.keys(result.vmHost).sort()).toEqual(
      result.vmHostAssets.map((name) => `deploy/issue-vm/${name}`),
    );
    for (const name of [
      "vm.sh",
      "disk.sh",
      "base-disk.sh",
      "provision.sh",
      "seal.sh",
      "image.env",
      "paws-issue-vm@.service",
      "paws-issue-vm-sleep-check@.service",
      "paws-issue-vm-pool.service",
      "paws-issue-vm-disk@.service",
      "paws-issue-vm.polkit",
      "paws-issue-vm-disk.polkit",
      "paws-issue-vm.sysusers",
    ])
      expect(result.vmHost[`deploy/issue-vm/${name}`]).toBe(name.endsWith(".sh") ? 0o755 : 0o644);
    expect(result.members).toContain("app/node_modules/left-pad/index.js");
    expect(result.members).toContain("app/node_modules/shared/index.js");
    for (const name of [...result.agents, "agent-only", "server-only"])
      expect(
        result.members.filter(
          (member) =>
            member.startsWith(`app/node_modules/${name}/`) || member === `app/node_modules/${name}`,
        ),
      ).toEqual([]);
    expect(result.members.filter((name) => name.startsWith("app/src/dashboard/"))).toEqual([]);
    expect(result.members.filter((name) => name.startsWith("app/src/db/"))).toEqual([
      "app/src/db/migrate.ts",
    ]);
    expect(result.members).toContain("app/src/dashboards/keep.ts");
    expect(result.members.filter((name) => name.startsWith("app/packages/"))).toEqual([
      "app/packages/plugin-example/src/plugin.ts",
    ]);
    const dashboard = ["@base-ui/react", "lucide-react", "react", "react-dom", "video.js"];
    for (const name of dashboard) expect(result.development).toContain(name);
    const packages = result.members
      .filter((name) => name.startsWith("app/node_modules/"))
      .flatMap((name) =>
        [...name.matchAll(/(?:^app\/|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/g)].map(
          (match) => match[1]!,
        ),
      );
    expect(packages.filter((name) => name.endsWith("-musl"))).toEqual([]);
    expect(packages.filter((name) => result.development.includes(name))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("the import check of the packed runner", () => {
  const check = async (app: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        new URL("../deploy/linux/runner-imports.ts", import.meta.url).pathname,
        app,
      ],
      { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };

  test("loads the runner of this checkout with every script it starts by path", async () => {
    const result = await check(new URL("..", import.meta.url).pathname);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "node_modules/playwright-core/index.js",
      "packages/plugin-opencode/src/turn.ts",
      "packages/plugin-tailscale/src/index.ts",
      "src/acp/ask-team-mcp.ts",
      "src/process/process-anchor.ts",
      "src/runner-cli/main.ts",
      "src/runner-worker/browser/child.ts",
    ]);
  });

  const files = {
    "src/runner-cli/main.ts": 'import "./index";',
    "src/runner-cli/index.ts":
      'import "left-pad";\nexport const child = new URL("../worker/child.ts", import.meta.url);',
    "src/worker/child.ts": 'import "playwright-core";',
    "packages/plugin-tailscale/src/index.ts": "export default {};",
    "node_modules/playwright-core/index.js": "module.exports = {};",
    "node_modules/left-pad/index.js": "module.exports = {};",
  };
  const named = (file: string) =>
    file.startsWith("node_modules/") ? basename(dirname(file)) : basename(file, ".ts");
  for (const missing of [null, ...Object.keys(files)]) {
    test(missing ? `fails without ${missing}` : "passes a complete package", async () => {
      const app = mkdtempSync(join(tmpdir(), "paws-runner-imports-"));
      try {
        for (const [name, content] of Object.entries(files))
          if (name !== missing) await Bun.write(join(app, name), content);
        const result = await check(app);
        expect(result.code).toBe(missing ? 1 : 0);
        if (missing) expect(result.stderr).toContain(named(missing));
      } finally {
        rmSync(app, { recursive: true, force: true });
      }
    });
  }
});

test("the release fails before building when the minimum runner version is above the tag, and names it", async () => {
  const steps: { name?: string; run?: string }[] = workflow.jobs.prepare.steps;
  const check = steps.findIndex((value) => value.name === "Check minimum runner versions");
  expect(check).toBeGreaterThan(
    steps.findIndex((value) => value.name === "Validate release version"),
  );
  expect(check).toBeLessThan(steps.findIndex((value) => value.name === "Build runner archive"));
  const { MINIMUM_RUNNER_VERSION } = await import("../src/runner-protocol/versions");
  const minimum = [...MINIMUM_RUNNER_VERSION];
  const below = [...minimum.slice(0, 2), minimum[2]! - 1].join(".");
  const run = async (version: string) => {
    const child = Bun.spawn(["/bin/bash", "-e", "-o", "pipefail", "-c", steps[check]!.run!], {
      cwd: new URL("../", import.meta.url).pathname,
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, RUNNER_VERSION: version },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    return { stderr, code };
  };
  const failed = await run(below);
  expect(failed.code).not.toBe(0);
  expect(failed.stderr).toContain(
    `MINIMUM_RUNNER_VERSION needs runner ${minimum.join(".")}, but this release is ${below}.`,
  );
  expect((await run(minimum.join("."))).code).toBe(0);
  expect((await run([minimum[0], minimum[1]! + 1, 0].join("."))).code).toBe(0);
});

test("release actions are immutable and builds have no environment or secrets", () => {
  for (const job of Object.values(workflow.jobs) as { steps: { uses?: string }[] }[]) {
    for (const step of job.steps) {
      if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
  }
  expect(workflow.on.pull_request_target).toBeUndefined();
  expect(workflow.jobs.build.environment).toBeUndefined();
  expect(JSON.stringify(workflow.jobs.build)).not.toContain("secrets.");
  expect(workflow.jobs.build.permissions).toEqual({
    contents: "read",
    attestations: "write",
    "id-token": "write",
  });
  expect(workflow.jobs.publish.if).toBe("github.event_name == 'release'");
  const steps = workflow.jobs["publish-apt"].steps;
  expect(steps[0].name).toBe("Gate tag on main and successful CI");
});

test("dry-run dispatch builds but never publishes, and publications retain their queue", () => {
  const evaluate = (expression: string, dry_run: boolean, resign_only: boolean) =>
    new Function(
      "github",
      "inputs",
      "needs",
      "startsWith",
      "always",
      `return (${expression.replace(/^\$\{\{ | \}\}$/g, "")})`,
    )(
      { event_name: "workflow_dispatch", ref: "refs/tags/v1.2.3" },
      { dry_run, resign_only },
      { build: { result: "success" } },
      (value: string, prefix: string) => value.startsWith(prefix),
      () => true,
    );
  for (const resign of [false, true]) {
    expect(evaluate(workflow.jobs.build.if, true, resign)).toBe(!resign);
    expect(evaluate(workflow.jobs.publish.if, true, resign)).toBe(false);
    expect(evaluate(workflow.jobs["publish-apt"].if, true, resign)).toBe(false);
  }
  for (const [dry_run, resign] of [
    [true, false],
    [true, true],
    [false, true],
    [false, false],
  ] as const) {
    expect(evaluate(workflow.jobs["publish-rpm"].if, dry_run, resign)).toBe(false);
  }
  expect(evaluate(workflow.jobs.build.if, false, true)).toBe(false);
  expect(evaluate(workflow.jobs["publish-apt"].if, false, true)).toBe(true);
  for (const concurrency of [
    workflow.concurrency,
    workflow.jobs["publish-apt"].concurrency,
    workflow.jobs["publish-rpm"].concurrency,
  ]) {
    expect(concurrency.queue).toBe("max");
    expect(concurrency["cancel-in-progress"]).toBe(false);
  }
});

test("the actual publication gate rejects off-main tags and unsuccessful CI", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-release-gate-"));
  const run = async (script: string, env = {}) => {
    const child = Bun.spawn(["bash", "-e", "-o", "pipefail", "-c", script], {
      cwd: root,
      env: { ...process.env, ...env },
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    return { code: await child.exited, stderr };
  };
  try {
    expect(
      (
        await run(`
      git init -b main origin
      cd origin
      git -c user.name=Test -c user.email=test@example.com commit --allow-empty -m initial
      git -c user.name=Test -c user.email=test@example.com tag -a v1.2.3 -m release
      git checkout -b outside
      git -c user.name=Test -c user.email=test@example.com commit --allow-empty -m outside
      git tag v1.2.4
      git checkout main
      mkdir ../bin
    `)
      ).code,
    ).toBe(0);
    writeFileSync(join(root, "bin/gh"), '#!/bin/sh\nprintf "%s\\n" "$CI_SUCCESS"\n', {
      mode: 0o755,
    });
    const gate = workflow.jobs["publish-apt"].steps[0].run.replace(
      '"https://github.com/$GITHUB_REPOSITORY.git"',
      '"$TEST_ORIGIN"',
    );
    for (const [index, [tag, success, expected]] of (
      [
        ["v1.2.3", "true", 0],
        ["v1.2.4", "true", 1],
        ["v1.2.3", "false", 1],
      ] as const
    ).entries()) {
      const result = await run(gate.replaceAll("/release-gate", `/gate-${index}`), {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        RUNNER_TEMP: root,
        GITHUB_REPOSITORY: "test/repository",
        RELEASE_TAG: tag,
        TEST_ORIGIN: join(root, "origin"),
        CI_SUCCESS: success,
      });
      if (result.code !== expected) throw new Error(result.stderr);
      expect(result.code).toBe(expected);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apt verification rejects an extra nested package before attestation", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-extra-deb-"));
  try {
    const script = workflow.jobs["publish-apt"].steps.find(
      (step: { name?: string }) => step.name === "Verify packages before repository signing",
    ).run;
    const child = Bun.spawn(
      [
        "bash",
        "-e",
        "-c",
        `
      mkdir -p "$RUNNER_TEMP/apt-packages/nested"
      cd "$RUNNER_TEMP/apt-packages"
      touch paws-{runner,control-plane}_1.2.3_{amd64,arm64}.deb nested/extra.deb
      ${script}
    `,
      ],
      { env: { ...process.env, RUNNER_TEMP: root }, stdout: "pipe", stderr: "pipe" },
    );
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).not.toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner packages use apt trust without a manifest signing job", () => {
  expect(workflow.jobs["sign-manifest"]).toBeUndefined();
  expect(workflow.jobs.build.needs).toEqual(["prepare", "compatibility"]);
  expect(JSON.stringify(workflow.jobs.build)).not.toContain("--signature");
  expect(JSON.stringify(workflow.jobs.prepare)).not.toContain("secrets.");
});

test("the release checks that the runner package holds its release in VERSION, its units in /usr/lib and no second archive", () => {
  const step: { run: string } = workflow.jobs.build.steps.find(
    (value: { name?: string }) => value.name === "Verify Debian package",
  );
  expect(step.run).toContain(
    'test "$(cat "$extracted/opt/paws-runner/VERSION")" = "$RUNNER_VERSION"',
  );
  expect(step.run).toContain("usr/lib/systemd/system/paws-runner.service");
  expect(step.run).toContain('test ! -e "$extracted/usr/lib/paws-runner-package/artifact.tar"');
  expect(step.run).not.toContain("release.py");
});

test("the release checks that the runner package carries what a VM host needs, and no VM account for every machine", () => {
  const step: { run: string } = workflow.jobs.build.steps.find(
    (value: { name?: string }) => value.name === "Verify Debian package",
  );
  for (const file of [
    "usr/lib/paws-runner-package/vm-host.py",
    "usr/lib/systemd/system/paws-issue-vm@.service",
    "opt/paws-runner/deploy/issue-vm/image.env",
    "opt/paws-runner/deploy/issue-vm/paws-issue-vm.polkit",
  ])
    expect(step.run).toContain(file);
  expect(step.run).toContain('test -x "$extracted/opt/paws-runner/deploy/issue-vm/$file"');
  expect(step.run).toContain('test ! -e "$extracted/usr/lib/sysusers.d/paws-issue-vm.conf"');
});

test("the dnf repository publishes only from a release, behind the same gate and environment as apt", () => {
  const job = workflow.jobs["publish-rpm"];
  const release = (tag: string, result: string) =>
    new Function(
      "github",
      "needs",
      "startsWith",
      "always",
      `return (${job.if.replace(/^\$\{\{ | \}\}$/g, "")})`,
    )(
      { event_name: "release", event: { release: { tag_name: tag } } },
      { build: { result } },
      (value: string, prefix: string) => value.startsWith(prefix),
      () => true,
    );
  expect(release("v1.2.3", "success")).toBe(true);
  expect(release("v1.2.3", "failure")).toBe(false);
  expect(release("1.2.3", "success")).toBe(false);
  expect(job.needs).toBe("build");
  expect(job.environment).toBe("release");
  expect(job.permissions).toEqual({ contents: "read", actions: "read" });
  expect(job.steps[0]).toEqual(workflow.jobs["publish-apt"].steps[0]);
  const publish = job.steps.find(
    (step: { name?: string }) => step.name === "Publish packages and metadata",
  );
  expect(publish.run).toBe('bash deploy/linux/publish-rpm.sh build "$RUNNER_TEMP/rpm-packages"');
  expect(Object.keys(publish.env).sort()).toEqual(
    Object.keys(
      workflow.jobs["publish-apt"].steps.find(
        (step: { name?: string }) => step.name === "Publish or renew metadata",
      ).env,
    )
      .filter((name) => name !== "EVENT")
      .sort(),
  );
});

test("dnf verification requires exactly one control-plane RPM per architecture", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-extra-rpm-"));
  const script = workflow.jobs["publish-rpm"].steps.find(
    (step: { name?: string }) => step.name === "Verify packages before repository signing",
  ).run;
  const run = async (setup: string) => {
    const child = Bun.spawn(["bash", "-e", "-c", `${setup}\n${script}`], {
      env: { ...process.env, RUNNER_TEMP: root, PATH: `${join(root, "bin")}:${process.env.PATH}` },
      stdout: "ignore",
      stderr: "pipe",
    });
    return { code: await child.exited, stderr: await new Response(child.stderr).text() };
  };
  try {
    const fixture = `
      rm -rf "$RUNNER_TEMP/rpm-packages" && mkdir -p "$RUNNER_TEMP/rpm-packages/nested" "$RUNNER_TEMP/bin"
      printf '#!/bin/sh\\nexit 0\\n' > "$RUNNER_TEMP/bin/gh" && chmod +x "$RUNNER_TEMP/bin/gh"
      cd "$RUNNER_TEMP/rpm-packages"
      for arch in x86_64 aarch64; do
        name=paws-control-plane-1.2.3-1.$arch.rpm
        printf '%s' "$arch" > "$name" && sha256sum "$name" > "$name.sha256"
      done
      cd - >/dev/null
    `;
    const accepted = await run(fixture);
    expect(accepted.stderr).toBe("");
    expect(accepted.code).toBe(0);
    expect(
      (await run(`${fixture}\ntouch "$RUNNER_TEMP/rpm-packages/nested/extra.rpm"`)).code,
    ).not.toBe(0);
    expect((await run(`${fixture}\nrm "$RUNNER_TEMP/rpm-packages/"*aarch64.rpm*`)).code).not.toBe(
      0,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
