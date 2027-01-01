import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealedCheckCommand } from "../sealed-launch";
import { RunnerBrowserSchema, RunnerCommandSchema } from "../../runner-protocol";
import { browserSandboxArgs } from "./index";
import { BrowserCheckFailure } from "./failure";
import { installSandboxArgs } from "./install";
import { assertIsolatedCheckGuest, trustedCheckInstall } from "../isolated-guest";

const browser = {
  on: "head",
  head: "a".repeat(40),
  preview: { command: "bun run start", port: 8080 },
  paths: ["/"],
  scriptGzip: Buffer.from(Bun.gzipSync(Buffer.from("1"))).toString("base64"),
  viewport: { width: 1440, height: 900 },
};

test("only relative pages, capped script and bounded viewport are accepted", () => {
  expect(RunnerBrowserSchema.safeParse(browser).success).toBe(true);
  expect(RunnerBrowserSchema.safeParse({ ...browser, install: "bun install" }).success).toBe(true);
  const checks = {
    id: "command",
    runnerId: "runner",
    workspaceId: "workspace",
    issuedAt: 1000,
    expiresAt: 2000,
    type: "checks",
    runId: "run",
    itemId: "item",
    generation: 1,
    repository: { id: "acme/project", baseSha: "a".repeat(40), mainSha: "b".repeat(40) },
    closeoutRulesFirst: true,
    rulecheckMode: "enforce",
    browser,
  };
  expect(RunnerCommandSchema.safeParse(checks).success).toBe(true);
  expect(
    RunnerCommandSchema.safeParse({ ...checks, browser: { ...browser, on: "base" } }).success,
  ).toBe(false);
  expect(
    RunnerCommandSchema.safeParse({
      ...checks,
      browser: { ...browser, on: "base", head: "b".repeat(40) },
    }).success,
  ).toBe(true);
  expect(RunnerCommandSchema.safeParse({ ...checks, account: true }).success).toBe(false);
  const long = { id: "a", run: "😀".repeat(4096), timeoutSeconds: 30 };
  expect(RunnerBrowserSchema.safeParse({ ...browser, setup: [long] }).success).toBe(true);

  for (const value of [
    { ...browser, paths: ["//outside.example"] },
    { ...browser, setup: [] },
    { ...browser, setup: [{ id: "a", run: "make\nid", timeoutSeconds: 30 }] },
    { ...browser, setup: [{ id: "a", run: "make", timeoutSeconds: 3601 }] },
    { ...browser, install: "" },
    { ...browser, install: "bun install\nid" },
    { ...browser, paths: Array.from({ length: 21 }, (_, i) => `/${i}`) },
    { ...browser, scriptGzip: "a".repeat(250_001) },
    { ...browser, viewport: { width: 10000, height: 900 } },
    { ...browser, preview: { ...browser.preview, fixtures: { OPENAI_API_KEY: "fixture" } } },
  ])
    expect(RunnerBrowserSchema.safeParse(value).success).toBe(false);
});

test("outer namespace mounts only named runtime, work and report paths", () => {
  const args = browserSandboxArgs(
    "/checkout",
    { bun: "/bun", playwright: "/playwright", child: "/child.ts" },
    { binPaths: [] },
  );
  expect(args).toContain("--unshare-all");
  expect(args).toContain("--die-with-parent");
  expect(args).toContain("--clearenv");
  expect(args).not.toContain("--share-net");
  expect(args).not.toContain("/var/lib/paws-agent");
  expect(args).not.toContain("/var/lib/paws-runner");
  expect(args).not.toContain("/run");
  expect(args).toContain("/driver/node_modules/playwright-core");
});

test("the install step has a network but no home, account, driver or git settings to change", () => {
  const checkout = mkdtempSync(join(tmpdir(), "paws-install-args-"));
  try {
    mkdirSync(join(checkout, ".git"));
    const args = installSandboxArgs(checkout, "/bun", { binPaths: ["/runtimes/node/bin"] });
    expect(args).not.toContain("--unshare-all");
    expect(args).not.toContain("--unshare-net");
    expect(args).toContain("--unshare-pid");
    expect(args).toContain("--clearenv");
    expect(args.join(" ")).toContain("--tmpfs /home");
    expect(args.join(" ")).toContain(`--ro-bind ${checkout}/.git /work/.git`);
    expect(args[args.indexOf("PATH") + 1]).toStartWith("/runtimes/node/bin:/tools:");
    for (const path of ["/var/lib/paws-agent", "/var/lib/paws-runner", "/etc/paws-runner", "/run"])
      expect(args).not.toContain(path);
    expect(args.some((value) => value.startsWith("/driver"))).toBe(false);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a failure keeps the end of the output, without secrets", () => {
  const token = `ghp_${"a".repeat(36)}`;
  const { message } = new BrowserCheckFailure("It failed.", `${"x".repeat(5000)} ${token} last`);
  expect(message).toStartWith("It failed.\n…");
  expect(message).toEndWith("last");
  expect(message).not.toContain(token);
  expect(message.length).toBeLessThan(3600);
  expect(new BrowserCheckFailure("It failed.").message).toBe("It failed.");
});

/* Why: It needs root's copy of the code and a kernel that lets a user start the namespaces. The
 * `page-check-sandbox` CI job has both, and a release is checked on a real runner the same way. */
test.skipIf(Bun.env.PAWS_VERIFY_BROWSER_SANDBOX !== "1")(
  "a real app is installed with a network, starts without one, and its page is measured",
  async () => {
    const { runBrowser } = await import("./index");
    const root = mkdtempSync(join(tmpdir(), "paws-browser-proof-"));
    const outside = join(root, "outside");
    const work = join(root, "work");
    const runtimes = join(root, "runtimes");
    const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("host") });
    const left = `${process.pid}31`;
    try {
      writeFileSync(outside, "synthetic-account-marker");
      mkdirSync(join(work, ".git"), { recursive: true });
      mkdirSync(join(work, "greeting"));
      mkdirSync(join(runtimes, "tool/bin"), { recursive: true });
      writeFileSync(join(runtimes, "tool/bin/pinned-tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(
        join(work, "package.json"),
        JSON.stringify({ name: "proof", dependencies: { greeting: "file:./greeting" } }),
      );
      writeFileSync(
        join(work, "greeting/package.json"),
        JSON.stringify({ name: "greeting", version: "1.0.0", main: "index.js" }),
      );
      writeFileSync(join(work, "greeting/index.js"), 'module.exports = "installed";');
      writeFileSync(
        join(work, "install.ts"),
        `
        import { existsSync, writeFileSync } from "node:fs";
        const fetched = await (await fetch("${host.url}")).text();
        let git = "read-only";
        try { writeFileSync("/work/.git/config", "planted"); git = "changed"; } catch {}
        writeFileSync("/work/seen.json", JSON.stringify({
          fetched, git, outside: existsSync(${JSON.stringify(outside)}) }));
      `,
      );
      const visit = (
        on: "base" | "head",
        preview: object,
        install?: string,
        setup?: { id: string; run: string; timeoutSeconds: number }[],
      ) => {
        const script = `(async () => {
          let other = "blocked";
          try { other = await (await fetch("http://127.0.0.1:8081/")).text(); } catch {}
          return { body: document.body.textContent, other };
        })()`;
        return runBrowser(
          RunnerBrowserSchema.parse({
            ...browser,
            on,
            preview: { port: 8080, ...preview },
            ...(setup ? { setup } : {}),
            ...(install ? { install } : {}),
            scriptGzip: Buffer.from(Bun.gzipSync(Buffer.from(script))).toString("base64"),
          }),
          {
            cwd: work,
            store: Bun.env.PAWS_VERIFY_BROWSER_STORE ?? join(root, "store"),
            runtimes: { folder: runtimes, binPaths: [join(runtimes, "tool/bin")] },
            signal: AbortSignal.timeout(180_000),
          },
        );
      };
      for (const on of ["base", "head"] as const) {
        writeFileSync(
          join(work, "app.ts"),
          `
          import { existsSync, readFileSync, writeFileSync } from "node:fs";
          import greeting from "greeting";
          const exposed = [${JSON.stringify(outside)}, "/scratch/request.json", "/driver/child.ts"]
            .some((path) => existsSync(path));
          let host = "unreachable";
          try { host = await (await fetch("${host.url}")).text(); } catch {}
          let git = "read-only";
          try { writeFileSync("/work/.git/config", "planted"); git = "changed"; } catch {}
          const seen = readFileSync("/work/seen.json", "utf8");
          Bun.serve({ hostname: "127.0.0.1", port: 8081, fetch: () =>
            new Response("other origin", { headers: { "Access-Control-Allow-Origin": "*" } }) });
          Bun.serve({ hostname: "127.0.0.1", port: 8080, fetch: () =>
            new Response("<html><body>" + [
              "${on}", exposed ? "exposed" : "private", greeting, host, git, seen,
            ].join(" ") + "</body></html>", { headers: { "Content-Type": "text/html" } }) });
        `,
        );
        const bytes = await visit(
          on,
          { command: "pinned-tool && bun --no-env-file --config=/dev/null app.ts" },
          `test "$(cat order)" = "one two" && (sleep ${left} &) && bun install.ts`,
          [
            { id: "one", run: "pinned-tool && printf one > order", timeoutSeconds: 30 },
            {
              id: "two",
              run: "test -e tried || { touch tried; exit 1; }; printf ' two' >> order && bun install",
              timeoutSeconds: 60,
            },
          ],
        );
        const [page] = JSON.parse(bytes.toString());
        expect(page.status).toBe(200);
        expect(page.result).toEqual({
          body: `${on} private installed unreachable read-only {"fetched":"host","git":"read-only","outside":false}`,
          other: "blocked",
        });
        expect(page.browser).toMatch(/^(Google Chrome|Chrome Headless Shell) \d+\./);
        expect(Buffer.from(page.screenshotBase64, "base64").subarray(0, 8).toString("hex")).toBe(
          "89504e470d0a1a0a",
        );
        expect(Bun.spawnSync(["pgrep", "-f", `^sleep ${left}$`]).stdout.toString()).toBe("");
      }
      const start = { command: "bun app.ts" };
      await expect(visit("head", start, "echo no such package; exit 3")).rejects.toThrow(
        "The install command failed with exit code 3.\nno such package",
      );
      await expect(
        visit("head", start, "touch installed", [{ id: "gen", run: "exit 5", timeoutSeconds: 30 }]),
      ).rejects.toThrow("The setup item gen failed with exit code 5.");
      expect(existsSync(join(work, "installed"))).toBe(false);
      await expect(visit("head", { command: "echo no config; exit 4" })).rejects.toThrow(
        /The app did not start for the page check\.\n.*exit code 4\.\nno config/,
      );
    } finally {
      await host.stop(true);
      rmSync(root, { force: true, recursive: true });
    }
  },
  370_000,
);

test("same-UID staging paths cannot substitute browser installation files", () => {
  expect(() => trustedCheckInstall("/tmp")).toThrow();
  expect(() => assertIsolatedCheckGuest("/tmp/nonexistent-paws-browser-marker")).toThrow();
});

test.skipIf(process.platform !== "linux")(
  "an isolated check runs beside the runner daemon, not beside another process of its user",
  () => {
    const proc = mkdtempSync(join(tmpdir(), "paws-check-guest-"));
    const uid = 990;
    const entry = (pid: number, owner: number, cgroup: string) => {
      mkdirSync(join(proc, String(pid)), { recursive: true });
      writeFileSync(join(proc, String(pid), "status"), `Uid:\t${owner}\t${owner}\t0\t0\n`);
      writeFileSync(join(proc, String(pid), "cgroup"), `0::${cgroup}\n`);
    };
    const allowed = () => assertIsolatedCheckGuest("/etc/passwd", proc, uid);
    try {
      entry(process.pid, uid, "/system.slice/paws-agent@01K00000000000000000000000.service");
      entry(process.pid + 1, uid, "/system.slice/paws-runner.service");
      entry(process.pid + 2, 0, "/system.slice/cron.service");
      expect(allowed).not.toThrow();
      for (const cgroup of [
        "/user.slice/user-990.slice/user@990.service/app.slice/paws-runner.service",
        "/system.slice/paws-agent@01K00000000000000000000001.service",
      ]) {
        entry(process.pid + 3, uid, cgroup);
        expect(allowed).toThrow("Another agent process");
      }
    } finally {
      rmSync(proc, { force: true, recursive: true });
    }
  },
);

test("a same-UID replacement of the signed request is refused before bwrap launches", () => {
  const root = mkdtempSync(join(tmpdir(), "paws-browser-seal-"));
  try {
    const source = join(root, "request");
    const approved = Buffer.from('{"path":"/approved"}');
    const args = sealedCheckCommand(
      [],
      ["/bin/echo", "browser-started"],
      [
        {
          source,
          dest: "/scratch/request.json",
          sha256: createHash("sha256").update(approved).digest("hex"),
          sizeBytes: approved.length,
          mode: "0400",
        },
      ],
    );
    writeFileSync(source, Buffer.alloc(approved.length, 65));
    const result = Bun.spawnSync(args, { env: { PATH: "/usr/bin:/bin" } });
    expect(result.exitCode).toBe(125);
    expect(result.stdout.toString()).not.toContain("browser-started");
    expect(result.stderr.toString()).toContain("paws sealed launch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
