import { expect, test } from "bun:test";
import { RunnerBrowserSchema } from "../../runner-protocol";
import { browserSandboxArgs } from "./index";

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
  const args = browserSandboxArgs(
    "/checkout",
    "/scratch-dir",
    "/bun",
    "/playwright",
    "/driver-child",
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

// Why: Running a privileged namespace in ordinary CI is not reliable. The release
// rehearsal must explicitly select this test on the target Linux worker.
test.skipIf(Bun.env.PAWS_VERIFY_BROWSER_SANDBOX !== "1")(
  "real app cannot read host files or driver files, and the isolated page is measured",
  async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { runBrowser } = await import("./index");
    const root = mkdtempSync(join(tmpdir(), "paws-browser-proof-"));
    const outside = join(root, "outside");
    const work = join(root, "work");
    try {
      await Bun.write(outside, "synthetic-account-marker");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(work);
      writeFileSync(
        join(work, "app.ts"),
        `
        import { existsSync } from "node:fs";
        const exposed = [${JSON.stringify(outside)}, "/scratch/request.json", "/driver/child.ts"]
          .some((path) => existsSync(path));
        Bun.serve({ hostname: "127.0.0.1", port: 8080, fetch: () =>
          new Response("<html><body>" + (exposed ? "exposed" : "private") + "</body></html>",
          { headers: { "Content-Type": "text/html" } }) });
      `,
      );
      const bytes = await runBrowser(
        RunnerBrowserSchema.parse({
          ...browser,
          preview: { command: "bun --no-env-file --config=/dev/null app.ts", port: 8080 },
          scriptGzip: Buffer.from(Bun.gzipSync(Buffer.from("document.body.textContent"))).toString(
            "base64",
          ),
        }),
        work,
        AbortSignal.timeout(180_000),
      );
      const [page] = JSON.parse(bytes.toString());
      expect(page.status).toBe(200);
      expect(page.result).toBe("private");
      expect(Buffer.from(page.screenshotBase64, "base64").subarray(0, 8).toString("hex")).toBe(
        "89504e470d0a1a0a",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
  190_000,
);
