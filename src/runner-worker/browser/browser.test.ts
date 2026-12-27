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
