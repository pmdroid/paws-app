import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealedCheckCommand } from "../sealed-launch";
import { RunnerBrowserSchema, RunnerCommandSchema } from "../../runner-protocol";
import { browserSandboxArgs } from "./index";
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

  for (const value of [
    { ...browser, paths: ["//outside.example"] },
    { ...browser, paths: Array.from({ length: 21 }, (_, i) => `/${i}`) },
    { ...browser, scriptGzip: "a".repeat(250_001) },
    { ...browser, viewport: { width: 10000, height: 900 } },
    { ...browser, preview: { ...browser.preview, fixtures: { OPENAI_API_KEY: "fixture" } } },
  ])
    expect(RunnerBrowserSchema.safeParse(value).success).toBe(false);
});

test("outer namespace mounts only named runtime, work and report paths", () => {
  const args = browserSandboxArgs("/checkout", "/bun", "/playwright");
  expect(args).toContain("--unshare-all");
  expect(args).toContain("--die-with-parent");
  expect(args).toContain("--clearenv");
  expect(args).not.toContain("--share-net");
  expect(args).not.toContain("/var/lib/paws-agent");
  expect(args).not.toContain("/var/lib/paws-runner");
  expect(args).not.toContain("/run");
  expect(args).toContain("/driver/node_modules/playwright-core");
});

/* Why: Ordinary CI cannot reliably start the namespace. The release rehearsal explicitly
 * selects this test on the target Linux worker. */
test.skipIf(Bun.env.PAWS_VERIFY_BROWSER_SANDBOX !== "1")(
  "real app cannot read host files or driver files, and the isolated page is measured",
  async () => {
    const { runBrowser } = await import("./index");
    const root = mkdtempSync(join(tmpdir(), "paws-browser-proof-"));
    const outside = join(root, "outside");
    const work = join(root, "work");
    try {
      await Bun.write(outside, "synthetic-account-marker");
      mkdirSync(work);
      for (const on of ["base", "head"] as const) {
        writeFileSync(
          join(work, "app.ts"),
          `
          import { existsSync } from "node:fs";
          const exposed = [${JSON.stringify(outside)}, "/scratch/request.json", "/driver/child.ts"]
            .some((path) => existsSync(path));
          Bun.serve({ hostname: "127.0.0.1", port: 8081, fetch: () =>
            new Response("other origin", { headers: { "Access-Control-Allow-Origin": "*" } }) });
          Bun.serve({ hostname: "127.0.0.1", port: 8080, fetch: () =>
            new Response("<html><body>${on}-" + (exposed ? "exposed" : "private") + "</body></html>",
            { headers: { "Content-Type": "text/html" } }) });
        `,
        );
        const script = `(async () => {
          let other = "blocked";
          try { other = await (await fetch("http://127.0.0.1:8081/")).text(); } catch {}
          return { body: document.body.textContent, other };
        })()`;
        const bytes = await runBrowser(
          RunnerBrowserSchema.parse({
            ...browser,
            on,
            preview: { command: "bun --no-env-file --config=/dev/null app.ts", port: 8080 },
            scriptGzip: Buffer.from(Bun.gzipSync(Buffer.from(script))).toString("base64"),
          }),
          work,
          AbortSignal.timeout(180_000),
        );
        const [page] = JSON.parse(bytes.toString());
        expect(page.status).toBe(200);
        expect(page.result).toEqual({ body: `${on}-private`, other: "blocked" });
        expect(Buffer.from(page.screenshotBase64, "base64").subarray(0, 8).toString("hex")).toBe(
          "89504e470d0a1a0a",
        );
      }
    } finally {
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
