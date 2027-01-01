import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { RunAgentResult } from "../acp";
import { parseRepositoryConfig } from "../repository-config";
import { pathsIn, stageBrowserPages, type PageChecks } from "./stage-browser";
import { StageToolBlocked } from "./stage-tool";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQt0AAAAASUVORK5CYII=";
const preview = { command: "bun start", port: 3000 };
const commits = { base: "a".repeat(40), head: "b".repeat(40) };
const request = { paths: ["/"], script: "({bytes:42})", viewport: { width: 1440, height: 900 } };

function report(
  runner: string,
  path = "/",
  screenshotBase64 = png,
  browser = "Google Chrome 156.0.8078.4",
): RunAgentResult {
  const contents = JSON.stringify([
    { path, status: 200, result: { bytes: 42 }, screenshotBase64, browser },
  ]);
  const output = new Blob([contents]);
  return {
    role: "implementer",
    stopReason: "end_turn",
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    checkRunnerId: runner,
    checkToolOutput: output,
    toolReport: {
      name: "browser",
      exitCode: 0,
      durationMs: 15,
      stderrTail: "",
      output: {
        id: "00000000-0000-4000-8000-000000000001",
        path: "browser.out",
        displayName: "Browser output",
        mimeType: "application/json",
        sizeBytes: output.size,
        sha256: createHash("sha256").update(contents).digest("hex"),
        attachToIssue: false,
      },
    },
  };
}

test("browser host pins the trusted commit, start command and runner for alternating visits", async () => {
  const commands: [PageChecks, string | undefined][] = [];
  const pages = stageBrowserPages(preview, ["/"], commits, async (command, runner) => {
    commands.push([command, runner]);
    return report("same-vm");
  });
  const base = await pages.launch("base");
  const head = await pages.launch("head");
  const first = await pages.visit({ handle: base, ...request });
  await pages.visit({ handle: head, ...request });
  expect(commands[0]?.[0]?.browser).toMatchObject({ preview, on: "base", head: commits.base });
  expect(commands[1]?.[0]?.browser).toMatchObject({ preview, on: "head", head: commits.head });
  expect(commands.map((value) => value[1])).toEqual([undefined, "same-vm"]);
  expect(
    Buffer.from(
      Bun.gunzipSync(Buffer.from(commands[0]![0]!.browser!.scriptGzip, "base64")),
    ).toString(),
  ).toBe(request.script);
  expect(commands[0]?.[0]?.browser).not.toHaveProperty("install");
  expect(first[0]?.result).toEqual({ bytes: 42 });
  expect(first[0]?.browser).toBe("Google Chrome 156.0.8078.4");
  expect(first[0]?.screenshot.type).toBe("image/png");
  await pages.close();
  await expect(pages.visit({ handle: base, ...request })).rejects.toThrow("one at a time");
});

test("unexpected paths, screenshots and runner movement refuse the observation", async () => {
  let response = report("vm");
  const pages = stageBrowserPages(preview, ["/"], commits, async () => response);
  const handle = await pages.launch("head");
  await expect(pages.visit({ handle, ...request, paths: ["/other"] })).rejects.toThrow(
    "trusted policy",
  );
  response = report("vm", "/other");
  await expect(pages.visit({ handle, ...request })).rejects.toThrow("unexpected pages");
  response = report("vm", "/", "invalid");
  await expect(pages.visit({ handle, ...request })).rejects.toThrow("invalid screenshot");
  response = report("vm");
  response.toolReport!.output.sha256 = "a".repeat(64);
  await expect(pages.visit({ handle, ...request })).rejects.toThrow("checksum");
  response = report("vm");
  await pages.visit({ handle, ...request });
  response = report("other-vm");
  await expect(pages.visit({ handle, ...request })).rejects.toThrow("runner changed");
});

test("setup goes to the runner in order, ahead of the install command", async () => {
  let sent: PageChecks | undefined;
  const setup = [
    { id: "install", run: "bun install", timeoutSeconds: 600 },
    { id: "gen", run: "make gen", timeoutSeconds: 30 },
  ];
  const app = { ...preview, setup, install: "bun run build" };
  const pages = stageBrowserPages(app, ["/"], commits, async (command) => {
    sent = command;
    return report("vm");
  });
  await pages.visit({ handle: await pages.launch("head"), ...request });
  expect(sent?.browser).toMatchObject({ preview, setup, install: "bun run build" });
  expect(sent?.browser?.preview).toEqual(preview);
});

test("the install command goes to the runner beside the start command", async () => {
  let sent: PageChecks | undefined;
  const app = { ...preview, install: "bun install --frozen-lockfile" };
  const pages = stageBrowserPages(app, ["/"], commits, async (command) => {
    sent = command;
    return report("vm");
  });
  await pages.visit({ handle: await pages.launch("head"), ...request });
  expect(sent?.browser).toMatchObject({ preview, install: app.install });
  expect(sent?.browser?.preview).toEqual(preview);
});

test("the runner's own reason is shown, and two browsers are never compared", async () => {
  let response: RunAgentResult = {
    ...report("vm"),
    errorMessage: "The install command failed with exit code 1.",
  };
  const pages = stageBrowserPages(preview, ["/"], commits, async () => response);
  const handle = await pages.launch("head");
  const failure = await pages.visit({ handle, ...request }).catch((error) => error);
  expect(failure).toBeInstanceOf(StageToolBlocked);
  expect(failure.message).toBe("The install command failed with exit code 1.");
  response = report("vm");
  await pages.visit({ handle, ...request });
  response = report("vm", "/", png, "Google Chrome 157.0.8100.0");
  await expect(pages.visit({ handle, ...request })).rejects.toThrow(
    "from Google Chrome 156.0.8078.4 to Google Chrome 157.0.8100.0",
  );
});

test("the trusted start config is bounded", () => {
  expect(
    parseRepositoryConfig(
      "version: 1\nbrowser_check: {command: bun start, port: 3000, install: bun install}",
    ).browser_check,
  ).toEqual({ ...preview, install: "bun install" });
  expect(
    parseRepositoryConfig(
      "version: 1\nbrowser_check: {command: bun start, port: 3000, install: ''}",
    ).error,
  ).toBeDefined();
  expect(
    parseRepositoryConfig("version: 1\nbrowser_check: {command: bun start, port: 3000}")
      .browser_check,
  ).toEqual(preview);
  expect(
    parseRepositoryConfig("version: 1\nbrowser_check: {command: bun start, port: 80}").error,
  ).toBeDefined();
  expect(
    parseRepositoryConfig("version: 1\nbrowser_check: {command: bun start, port: 3000, token: x}")
      .error,
  ).toBeDefined();
});

test("a check may open every address its options hold, whatever the option is called", () => {
  expect(pathsIn({ pages: ["/", "/shop"], schemes: "both", start: { page: "/start" } })).toEqual([
    "/",
    "/shop",
    "/start",
  ]);
  expect(pathsIn({ rounds: 3 })).toEqual([]);
});
