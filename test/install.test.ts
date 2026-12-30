import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";

const script = resolve(import.meta.dir, "../deploy/linux/install.sh");
const conffileOptions = "-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";

function digest(body: string) {
  return createHash("sha256").update(body).digest("hex");
}

function checksum(name: string, body: string) {
  return `${digest(body)}  ${name}\n`;
}

function writeExecutable(directory: string, name: string, body: string) {
  const path = join(directory, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function fakes(directory: string) {
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeExecutable(
    bin,
    "id",
    '#!/bin/sh\nif [ "$1" = "-u" ]; then printf \'%s\\n\' "${FAKE_UID:-0}"; exit 0; fi\nexit 1\n',
  );
  writeExecutable(
    bin,
    "dpkg",
    '#!/bin/sh\nif [ "$1" = "--print-architecture" ]; then printf \'%s\\n\' "${FAKE_ARCH:-amd64}"; exit 0; fi\nexit 1\n',
  );
  writeExecutable(
    bin,
    "apt-get",
    `#!/bin/sh
printf '%s\\n' "$*" >> "$PAWS_APT_LOG"
test "$DEBIAN_FRONTEND" = noninteractive || exit 2
if [ "$1" = update ]; then exit 0; fi
if [ "$1" = install ]; then
  printf '%s\n' "\${PAWS_RUNNER_DOCKER_ACCESS-unset}" > "$PAWS_APT_LOG.docker"
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      -y|--reinstall) shift ;;
      -o) shift 2 ;;
      rootlesskit|uidmap|slirp4netns|dbus-user-session) shift ;;
      paws-runner*) printf package > "$PAWS_INSTALLED_DEB"; exit 0 ;;
      paws-control-plane*) printf '%s' "$1" > "$PAWS_INSTALLED_DEB"; exit 0 ;;
      *) exit 1 ;;
    esac
  done
  exit 0
fi
exit 1
`,
  );
}

function serve(routes: Record<string, string>, latest: string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/latest") return Response.redirect(`${url.origin}${latest}`, 302);
      if (url.pathname.startsWith("/tag/")) return new Response("release");
      const body = routes[url.pathname];
      if (body === undefined) return new Response("missing", { status: 404 });
      return new Response(body);
    },
  });
}

async function install(args: string[], env: Record<string, string>) {
  const copy = join(env.HOME!, "installer.sh");
  writeFileSync(
    copy,
    readFileSync(script, "utf8")
      .replaceAll("/usr/share/keyrings", join(env.HOME!, "keyrings"))
      .replaceAll("/etc/apt/sources.list.d", join(env.HOME!, "sources"))
      .replaceAll("/etc/yum.repos.d", join(env.HOME!, "yum.repos.d"))
      .replaceAll("/etc/paws-runner", join(env.HOME!, "paws-runner")),
  );
  const child = Bun.spawn(["/bin/sh", copy, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

async function withRelease(
  routes: Record<string, string>,
  latest: string,
  run: (origin: string, directory: string, aptLog: string, installed: string) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "paws-install-"));
  const aptLog = join(directory, "apt.log");
  const installed = join(directory, "installed.deb");
  fakes(directory);
  const server = serve({ "/paws.gpg": "repository-key", ...routes }, latest);
  try {
    await run(server.url.origin, directory, aptLog, installed);
  } finally {
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}

function envFor(
  origin: string,
  directory: string,
  aptLog: string,
  installed: string,
  extra: Record<string, string> = {},
) {
  return {
    PATH: `${join(directory, "bin")}:/usr/bin:/bin`,
    HOME: directory,
    TMPDIR: directory,
    LANG: "C",
    PAWS_RUNNER_DOWNLOAD_BASE: origin,
    PAWS_RUNNER_ALLOW_HTTP_BASE: "1",
    PAWS_APT_LOG: aptLog,
    PAWS_INSTALLED_DEB: installed,
    ...extra,
  };
}

test("installer rejects a non-root caller before download", async () => {
  const name = "paws-runner_1.2.3_amd64.deb";
  const body = "package";
  await withRelease(
    {
      [`/download/v1.2.3/${name}`]: body,
      [`/download/v1.2.3/${name}.sha256`]: checksum(name, body),
    },
    "/tag/v1.2.3",
    async (origin, directory, aptLog, installed) => {
      const result = await install(
        ["--runner"],
        envFor(origin, directory, aptLog, installed, { FAKE_UID: "1000" }),
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("curl -fsSL https://get.paws.boo | sudo sh");
      expect(existsSync(aptLog)).toBe(false);
    },
  );
});

test("installer installs latest through apt with the mirror keyring and source", async () => {
  const name = "paws-runner_1.2.3_amd64.deb";
  const body = "amd64-package";
  await withRelease(
    {
      [`/download/v1.2.3/${name}`]: body,
      [`/download/v1.2.3/${name}.sha256`]: checksum(name, body),
    },
    "/tag/v1.2.3/",
    async (origin, directory, aptLog, installed) => {
      const result = await install(["--runner"], envFor(origin, directory, aptLog, installed));
      expect(result.code).toBe(0);
      expect(readFileSync(join(directory, "keyrings/paws.gpg"), "utf8")).toBe("repository-key");
      expect(readFileSync(join(directory, "sources/paws.list"), "utf8")).toContain(
        origin + " stable main",
      );
      expect(readFileSync(installed, "utf8")).toBe("package");
      const log = readFileSync(aptLog, "utf8");
      expect(log.startsWith("update\ninstall -y ")).toBe(true);
      expect(log).toBe(`update\ninstall -y ${conffileOptions} paws-runner\n`);
    },
  );
});

test("installer replaces the source a .deb added for the same repository and keeps another one", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const packaged = join(directory, "sources/paws.sources");
    mkdirSync(join(directory, "sources"));
    const env = envFor(origin, directory, aptLog, installed);
    writeFileSync(packaged, `Types: deb\nURIs: ${origin.replace(/\/$/, "")}\nSuites: stable\n`);
    expect((await install(["--runner"], env)).code).toBe(0);
    expect(existsSync(packaged)).toBe(false);
    writeFileSync(packaged, "Types: deb\nURIs: https://mirror.example/apt\nSuites: stable\n");
    expect((await install(["--runner"], env)).code).toBe(0);
    expect(existsSync(packaged)).toBe(true);
  });
});

test("installer selects the requested version and architecture", async () => {
  const name = "paws-runner_2.0.0_arm64.deb";
  const body = "arm64-package";
  await withRelease(
    {
      [`/download/v2.0.0/${name}`]: body,
      [`/download/v2.0.0/${name}.sha256`]: checksum(name, body),
      "/download/v1.2.3/paws-runner_1.2.3_amd64.deb": "wrong",
    },
    "/tag/v1.2.3",
    async (origin, directory, aptLog, installed) => {
      const result = await install(
        ["--runner", "v2.0.0"],
        envFor(origin, directory, aptLog, installed, { FAKE_ARCH: "arm64" }),
      );
      expect(result.code).toBe(0);
      expect(readFileSync(installed, "utf8")).toBe("package");
      expect(result.stdout).toContain("Installing paws-runner 2.0.0 (arm64)");
      expect(readFileSync(aptLog, "utf8")).toBe(
        `update\ninstall -y ${conffileOptions} paws-runner=2.0.0\n`,
      );
    },
  );
});

test("installer accepts a pinned version without a v prefix", async () => {
  const name = "paws-runner_0.4.0_amd64.deb";
  const body = "bare-tag";
  await withRelease(
    {
      [`/download/0.4.0/${name}`]: body,
      [`/download/0.4.0/${name}.sha256`]: checksum(name, body),
    },
    "/tag/0.4.0",
    async (origin, directory, aptLog, installed) => {
      const result = await install(
        ["--runner", "0.4.0"],
        envFor(origin, directory, aptLog, installed),
      );
      expect(result.code).toBe(0);
      expect(readFileSync(installed, "utf8")).toBe("package");
    },
  );
});

test("installer refuses an unsupported architecture and an invalid version", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const architecture = await install(
      ["--runner"],
      envFor(origin, directory, aptLog, installed, { FAKE_ARCH: "i386" }),
    );
    expect(architecture.code).not.toBe(0);
    expect(architecture.stderr).toContain("Unsupported architecture: i386");
    const version = await install(
      ["--runner", "1.2"],
      envFor(origin, directory, aptLog, installed, { FAKE_UID: "1000" }),
    );
    expect(version.code).not.toBe(0);
    expect(version.stderr).toContain("Version must look like 1.2.3");
  });
});

test("installer help and the default download command stay on https", () => {
  const source = readFileSync(script, "utf8");
  expect(source).toContain("curl --proto '=https' --tlsv1.2 -fsSL");
  expect(source).toContain("https://get.paws.boo/apt");
});

test("every APT install resolves conffile prompts noninteractively", () => {
  for (const path of [script, resolve(import.meta.dir, "../deploy/issue-vm/provision.sh")]) {
    const installs = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => /\bapt-get\b.*\binstall\s/.test(line));
    expect(installs.length).toBeGreaterThan(0);
    for (const line of installs) {
      expect(line).toContain("-o Dpkg::Options::=--force-confdef");
      expect(line).toContain("-o Dpkg::Options::=--force-confold");
    }
  }
});

test("the issue VM image includes Docker Compose v2 in its APT packages", () => {
  const image = readFileSync(resolve(import.meta.dir, "../deploy/issue-vm/image.env"), "utf8");
  const packages = /^APT_PACKAGES="([^"]*)"$/m.exec(image)?.[1]?.split(/\s+/);
  expect(packages).toContain("docker-compose-v2");
});

test("installer refuses an http download base outside the loopback opt-in", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const remote = await install(
      ["--runner", "1.2.3"],
      envFor(origin, directory, aptLog, installed, {
        PAWS_RUNNER_DOWNLOAD_BASE: "http://example.com/releases",
      }),
    );
    expect(remote.code).not.toBe(0);
    expect(remote.stderr).toContain("Download base must use https");
    const loopback = await install(
      ["--runner", "1.2.3"],
      envFor(origin, directory, aptLog, installed, { PAWS_RUNNER_ALLOW_HTTP_BASE: "" }),
    );
    expect(loopback.code).not.toBe(0);
    expect(loopback.stderr).toContain("Refusing a non-HTTPS download base");
    expect(existsSync(aptLog)).toBe(false);
  });
});

test("installer passes the Docker access choice to package configuration", async () => {
  const name = "paws-runner_1.2.3_amd64.deb";
  const body = "package";
  await withRelease(
    {
      [`/download/v1.2.3/${name}`]: body,
      [`/download/v1.2.3/${name}.sha256`]: checksum(name, body),
    },
    "/tag/v1.2.3",
    async (origin, directory, aptLog, installed) => {
      const choice = () => readFileSync(`${aptLog}.docker`, "utf8").trim();
      const env = envFor(origin, directory, aptLog, installed);
      expect((await install(["--runner"], env)).code).toBe(0);
      expect(choice()).toBe("unset");
      expect((await install(["--runner", "--docker-access", "1.2.3"], env)).code).toBe(0);
      expect(choice()).toBe("grant");
      expect(readFileSync(aptLog, "utf8")).toContain(
        `install --reinstall -y ${conffileOptions} paws-runner=1.2.3`,
      );
      expect((await install(["--runner", "1.2.3", "--no-docker-access"], env)).code).toBe(0);
      expect(choice()).toBe("deny");
      const fromEnv = await install(
        ["--runner"],
        envFor(origin, directory, aptLog, installed, { PAWS_RUNNER_DOCKER_ACCESS: "grant" }),
      );
      expect(fromEnv.code).toBe(0);
      expect(choice()).toBe("grant");
      const flagWins = await install(
        ["--runner", "--no-docker-access"],
        envFor(origin, directory, aptLog, installed, { PAWS_RUNNER_DOCKER_ACCESS: "grant" }),
      );
      expect(flagWins.code).toBe(0);
      expect(choice()).toBe("deny");
    },
  );
});

test("installer refuses conflicting or invalid Docker access choices before download", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const env = envFor(origin, directory, aptLog, installed);
    const both = await install(["--runner", "--docker-access", "--no-docker-access"], env);
    expect(both.code).not.toBe(0);
    expect(both.stderr).toContain("Pass only one of --docker-access and --no-docker-access");
    const invalid = await install(
      ["--runner", "1.2.3"],
      envFor(origin, directory, aptLog, installed, { PAWS_RUNNER_DOCKER_ACCESS: "yes" }),
    );
    expect(invalid.code).not.toBe(0);
    expect(invalid.stderr).toContain("PAWS_RUNNER_DOCKER_ACCESS must be grant or deny");
    const twoVersions = await install(["--runner", "1.2.3", "1.2.4"], env);
    expect(twoVersions.code).not.toBe(0);
    expect(existsSync(aptLog)).toBe(false);
  });
});

test("installer adds the rootless Docker tools before the package when Docker access is granted", async () => {
  const name = "paws-runner_1.2.3_amd64.deb";
  const body = "package";
  await withRelease(
    {
      [`/download/v1.2.3/${name}`]: body,
      [`/download/v1.2.3/${name}.sha256`]: checksum(name, body),
    },
    "/tag/v1.2.3",
    async (origin, directory, aptLog, installed) => {
      const env = envFor(origin, directory, aptLog, installed);
      const installs = () =>
        readFileSync(aptLog, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("install "));
      writeExecutable(join(directory, "bin"), "dockerd", "#!/bin/sh\nexit 0\n");
      expect((await install(["--runner", "--docker-access", "1.2.3"], env)).code).toBe(0);
      expect(installs()).toHaveLength(2);
      expect(installs()[0]).toBe(
        `install -y ${conffileOptions} rootlesskit uidmap slirp4netns dbus-user-session`,
      );
      expect(installs()[1]).toBe(`install --reinstall -y ${conffileOptions} paws-runner=1.2.3`);
      rmSync(aptLog);
      expect((await install(["--runner", "--no-docker-access", "1.2.3"], env)).code).toBe(0);
      expect(installs()).toHaveLength(1);
      expect(installs()[0]).toBe(`install --reinstall -y ${conffileOptions} paws-runner=1.2.3`);
      rmSync(join(directory, "bin", "dockerd"));
      if (!existsSync("/usr/bin/dockerd") && !existsSync("/bin/dockerd")) {
        rmSync(aptLog);
        expect((await install(["--runner", "--docker-access", "1.2.3"], env)).code).toBe(0);
        expect(installs()).toHaveLength(1);
      }
    },
  );
});

test("installer gives a VM host no Docker access for agents and refuses a machine with both markers", async () => {
  const name = "paws-runner_1.2.3_amd64.deb";
  const body = "package";
  await withRelease(
    {
      [`/download/v1.2.3/${name}`]: body,
      [`/download/v1.2.3/${name}.sha256`]: checksum(name, body),
    },
    "/tag/v1.2.3",
    async (origin, directory, aptLog, installed) => {
      const env = envFor(origin, directory, aptLog, installed);
      const installs = () =>
        readFileSync(aptLog, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("install "));
      const markers = join(directory, "paws-runner");
      mkdirSync(markers);
      writeFileSync(join(markers, "vm-host"), "");
      writeExecutable(join(directory, "bin"), "dockerd", "#!/bin/sh\nexit 0\n");
      const granted = await install(["--runner", "--docker-access", "1.2.3"], env);
      expect(granted.code).not.toBe(0);
      expect(granted.stderr).toContain("A VM host runs no agents");
      expect(existsSync(aptLog)).toBe(false);
      expect((await install(["--runner", "1.2.3"], env)).code).toBe(0);
      expect(installs()).toEqual([`install -y ${conffileOptions} paws-runner=1.2.3`]);
      expect(readFileSync(`${aptLog}.docker`, "utf8").trim()).toBe("unset");
      rmSync(aptLog);
      writeFileSync(join(markers, "issue-vm"), "");
      const both = await install(["--runner", "1.2.3"], env);
      expect(both.code).not.toBe(0);
      expect(both.stderr).toContain("A machine is a VM host or an issue VM");
      expect(existsSync(aptLog)).toBe(false);
      rmSync(join(markers, "vm-host"));
      expect((await install(["--runner", "--docker-access", "1.2.3"], env)).code).toBe(0);
    },
  );
});

test("the installer's Docker prompt offers rootless Docker for agent jobs, not the docker group", () => {
  const text = readFileSync(script, "utf8");
  const start = text.indexOf("/dev/tty");
  const end = text.indexOf("read -r answer", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const prompt = text.slice(start, end);
  expect(prompt).toContain("Set up rootless Docker for agent jobs? [y/N]");
  expect(prompt).toContain("runs as paws-runner, the account agents run as, not as root");
  expect(prompt).not.toContain("Add the paws-runner service account to the docker group");
});

test("installer installs the control plane by default", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const result = await install([], envFor(origin, directory, aptLog, installed));
    expect(result.code).toBe(0);
    expect(readFileSync(join(directory, "sources/paws.list"), "utf8")).toContain(
      origin + " stable main",
    );
    expect(readFileSync(installed, "utf8")).toBe("paws-control-plane");
    expect(readFileSync(aptLog, "utf8")).toBe(
      `update\ninstall -y ${conffileOptions} paws-control-plane\n`,
    );
    expect(result.stdout).toContain("/etc/paws/control-plane.env");
  });
});

test("installer pins the control plane version", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const result = await install(["1.2.3"], envFor(origin, directory, aptLog, installed));
    expect(result.code).toBe(0);
    expect(readFileSync(installed, "utf8")).toBe("paws-control-plane=1.2.3");
  });
});

test("installer refuses runner Docker options without --runner", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const result = await install(["--docker-access"], envFor(origin, directory, aptLog, installed));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("add --runner");
    expect(existsSync(aptLog)).toBe(false);
  });
});

test("installer asks a non-root caller to rerun with --runner for a runner", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    const result = await install(
      ["--runner"],
      envFor(origin, directory, aptLog, installed, { FAKE_UID: "1000" }),
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("curl -fsSL https://get.paws.boo | sudo sh -s -- --runner");
  });
});

function dnfHost(directory: string, aptLog: string) {
  const bin = join(directory, "dnf-bin");
  mkdirSync(bin);
  for (const tool of ["curl", "mktemp", "rm", "install", "chmod", "uname", "cat"]) {
    const path = ["/usr/bin", "/bin"].map((prefix) => join(prefix, tool)).find(existsSync);
    if (!path) throw new Error(`Missing ${tool}`);
    symlinkSync(path, join(bin, tool));
  }
  writeExecutable(
    bin,
    "id",
    '#!/bin/sh\nif [ "$1" = "-u" ]; then printf \'%s\\n\' "${FAKE_UID:-0}"; exit 0; fi\nexit 1\n',
  );
  writeExecutable(bin, "dnf", `#!/bin/sh\nprintf '%s\\n' "$*" >> "${aptLog}.dnf"\n`);
  return bin;
}

test("installer installs the control plane through dnf on a host without apt-get", async () => {
  await withRelease(
    { "/rpm/paws.asc": "armored-key" },
    "/tag/v1.2.3",
    async (origin, directory, aptLog, installed) => {
      const bin = dnfHost(directory, aptLog);
      const env = { ...envFor(origin, directory, aptLog, installed), PATH: bin };
      const latest = await install([], env);
      expect(latest.stderr).toBe("");
      expect(latest.code).toBe(0);
      expect(readFileSync(join(directory, "yum.repos.d/paws.repo"), "utf8")).toBe(
        [
          "[paws]",
          "name=Paws",
          `baseurl=${origin}/rpm`,
          "enabled=1",
          "gpgcheck=1",
          "repo_gpgcheck=1",
          `gpgkey=${origin}/rpm/paws.asc`,
          "metadata_expire=6h",
          "",
        ].join("\n"),
      );
      expect(latest.stdout).toContain(
        "Set the public URL and TLS paths in /etc/paws/control-plane.env, then run: sudo systemctl restart paws.service",
      );
      expect((await install(["v1.2.3"], env)).code).toBe(0);
      expect(readFileSync(`${aptLog}.dnf`, "utf8")).toBe(
        "install -y --refresh paws-control-plane\ninstall -y --refresh paws-control-plane-1.2.3\n",
      );
      expect(existsSync(aptLog)).toBe(false);
      expect(existsSync(join(directory, "sources/paws.list"))).toBe(false);
    },
  );
});

test("installer refuses a runner on a dnf host and an empty dnf repository key", async () => {
  await withRelease(
    { "/rpm/paws.asc": "" },
    "/tag/v1.2.3",
    async (origin, directory, aptLog, installed) => {
      const bin = dnfHost(directory, aptLog);
      const env = { ...envFor(origin, directory, aptLog, installed), PATH: bin };
      const runner = await install(["--runner"], env);
      expect(runner.code).not.toBe(0);
      expect(runner.stderr).toContain("There is no paws-runner RPM");
      const empty = await install([], env);
      expect(empty.code).not.toBe(0);
      expect(empty.stderr).toContain("Empty repository key");
      expect(existsSync(`${aptLog}.dnf`)).toBe(false);
      expect(existsSync(join(directory, "yum.repos.d/paws.repo"))).toBe(false);
    },
  );
});

test("installer prefers apt when a host has both apt-get and dnf", async () => {
  await withRelease({}, "/tag/v1.2.3", async (origin, directory, aptLog, installed) => {
    writeExecutable(join(directory, "bin"), "dnf", "#!/bin/sh\nexit 1\n");
    const result = await install([], envFor(origin, directory, aptLog, installed));
    expect(result.code).toBe(0);
    expect(readFileSync(aptLog, "utf8")).toBe(
      `update\ninstall -y ${conffileOptions} paws-control-plane\n`,
    );
    expect(existsSync(join(directory, "yum.repos.d/paws.repo"))).toBe(false);
  });
});

test("RPM smoke checks retry only Fedora updates metadata drift and still require a successful retry", () => {
  const directory = mkdtempSync(join(tmpdir(), "rpm-mirror-"));
  try {
    const repo = join(directory, "fedora-updates.repo");
    const metalink =
      "https://mirrors.fedoraproject.org/metalink?repo=updates-released-f45&arch=x86_64";
    const template = metalink.replace("45", "$releasever").replace("x86_64", "$basearch");
    const original = `[updates]\nmetalink=${template}\ngpgcheck=1\n[updates-source]\nmetalink=${template}-source\n`;
    const drift = `>>> Downloading successful, but checksum doesn't match.\nFailed to download metadata (metalink: "${metalink}") for repository "updates": Usable URL not found`;
    const run = (error: string, second: number) => {
      writeFileSync(repo, original);
      return Bun.spawnSync([
        "bash",
        resolve(import.meta.dir, "../deploy/linux/test-rpm-command.sh"),
        repo,
        "bash",
        "-c",
        'echo attempt; if grep -q country=DE "$0"; then exit "$2"; fi; echo "$1" >&2; exit 7',
        repo,
        error,
        String(second),
      ]);
    };
    expect(run(drift, 0).exitCode).toBe(0);
    expect(readFileSync(repo, "utf8")).toBe(original.replace(template, template + "&country=DE"));
    expect(run(drift, 8).exitCode).toBe(8);
    for (const error of [
      drift.replace(metalink, metalink + "&country=DE"),
      drift.replace('"updates"', '"paws"'),
      drift + "\nInvalid signature",
      "checksum mismatch",
    ]) {
      expect(run(error, 0).exitCode).toBe(7);
      expect(readFileSync(repo, "utf8")).toBe(original);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("guided installation cannot change a runner or silently choose another owner", async () => {
  await withRelease({}, "/tag/1.0.0", async (origin, directory, aptLog, installed) => {
    const env = envFor(origin, directory, aptLog, installed);
    for (const args of [["--setup", "--runner"], ["--setup", "--team-setup"], ["--setup"]]) {
      const result = await install(args, env);
      expect(result.code).toBe(1);
      expect(existsSync(aptLog)).toBe(false);
    }
  });
});
