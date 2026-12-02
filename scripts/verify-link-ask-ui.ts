import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
// The overview's Needs you list with the four kinds of link asks, the "Closeout needs your
// help" card and the Risk card on the issue page, against the real status handler, and the
// risk gate note in Settings › Merging on a Paws without an https link.
// Usage: bun run build:dashboard && bun --no-env-file scripts/verify-link-ask-ui.ts <screenshot dir>
import { chromium, expect } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RISK_GATE_NEEDS_PUBLIC_URL } from "../src/loop";
import { handleMergeSettingsRequest } from "../src/settings";
import { handleStatusRequest } from "../src/dashboard";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const snapshot = fullStatusFixture();
snapshot.source = "live";
const template = snapshot.items.find((item) => item.id === "ENG-103")!;
template.title = "Closeout docs-site check";
snapshot.verdicts.push({
  ...snapshot.verdicts[0]!,
  itemId: template.id,
  decision: "blocked",
  attempt: 3,
  headSha: "f582072aa1",
  failingCheck: "docs-site-check",
  summary: "docs-site-check failed.",
  sealed: false,
  checks: [],
  links: [],
});
const question = snapshot.questions[0]!;
const add = (id: string, title: string) =>
  snapshot.items.push({ ...template, id, title, runId: null, links: [] });
add("ENG-105", "Audit settings page");
add("ENG-106", "Session token rotation");
const linkAsk = (
  id: string,
  itemId: string,
  kind: "bypass" | "screenshots" | "risk" | "question",
  head: string,
  title: string,
  detail: string,
  anchor: string,
) => ({
  ...question,
  id,
  itemId,
  runId: null,
  title,
  body: detail,
  context: "",
  options: [],
  recommendedOption: null,
  answerable: false,
  linkAsk: {
    kind,
    head,
    title,
    detail,
    link: `https://paws.example/dashboard/issues/${itemId}#${anchor}`,
  },
});
const questions = [
  linkAsk(
    "Q-50",
    "ENG-103",
    "bypass",
    "f582072aa1",
    "Closeout needs your decision on f582072.",
    "Closeout stopped on f582072: 1 check failed (docs-site-check). Bypass a failed check for this commit with a reason, send the agent guidance, or stop.",
    "closeout",
  ),
  linkAsk(
    "Q-51",
    "ENG-105",
    "screenshots",
    "4b317d5bb2",
    "The screens of 4b317d5 need your visual review.",
    "3 changed screens wait for your visual review of 4b317d5.",
    "visual-review",
  ),
  linkAsk(
    "Q-52",
    "ENG-106",
    "risk",
    "c0ffee1cc3",
    "High-risk changes in c0ffee1 need your approval.",
    "High-risk paths changed: src/auth/session.ts. Approve before merge.",
    "risk",
  ),
  linkAsk(
    "Q-53",
    "ENG-100",
    "question",
    "9a8b7c6dd4",
    "Paws needs your answer on 9a8b7c6.",
    "How long should export download links stay valid?",
    "question",
  ),
];
questions[0]!.linkAsk = {
  ...questions[0]!.linkAsk,
  bypass: {
    policyDigest: "sha256:0eadf4c9d1e2f3",
    passed: [
      "install",
      "lint",
      "format",
      "typecheck",
      "test",
      "build-dashboard",
      "links",
      "independent-review",
    ],
    checks: [
      {
        id: "docs-site-check",
        kind: "command",
        state: "failed",
        attempt: 3,
        finding:
          "bun run docs:build\nBuilding documentation…\nError: docs site build failed\nerror TS2307: Cannot find module './missing' or its corresponding type declarations.\nerror: script docs:build exited with code 1",
      },
    ],
  },
};
questions[2]!.linkAsk = {
  ...questions[2]!.linkAsk,
  risk: {
    paths: ["src/auth/session.ts", "src/auth/tokens.ts"],
    summary: "Closeout accepted c0ffee1: 9 checks passed.",
    findings: [
      {
        id: "independent-review",
        finding:
          "P3 src/auth/session.ts: the previous token stays valid for 60 seconds after rotation. Intended, and covered by a test.",
      },
    ],
  },
};
snapshot.questions = questions;

const configPath = join(mkdtempSync(join(tmpdir(), "paws-risk-gate-")), "config.toml");
writeFileSync(configPath, '[merge]\norder = "queue"\nmain_moved = "closeout"\n');

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return new Response(null, { status: 404 });
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
    // A Paws that only listens on localhost: Settings › Merging says why the risk gate is off.
    const merging = await handleMergeSettingsRequest(request, {
      configPath,
      csrfToken: "ui-fixture",
      riskGate: { on: false, reason: RISK_GATE_NEEDS_PUBLIC_URL },
    });
    if (merging) return merging;
    return (
      (await handleStatusRequest(request, {
        provider: fixtureProvider(snapshot),
        csrfToken: "ui-fixture",
      })) ?? new Response(null, { status: 404 })
    );
  },
});
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}),
});
const errors: string[] = [];
try {
  for (const scheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`http://127.0.0.1:${server.port}/dashboard/`);
      for (const name of ["Review bypass", "Review screenshots", "Review risk", "Answer question"])
        await expect(page.getByRole("link", { name: new RegExp(`^${name}`) })).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.screenshot({
        path: join(directory, `needs-you-${scheme}-${width}.png`),
        fullPage: true,
      });
      await page.getByRole("link", { name: /^Review bypass/ }).click();
      await expect(page).toHaveURL(/\/dashboard\/issues\/ENG-103#closeout$/);
      const card = page.locator("#closeout");
      await expect(
        card.getByRole("heading", { name: /Closeout decision docs-site-check failed/ }),
      ).toBeVisible();
      await expect(page.locator(".issue-blocking")).toHaveCount(0);
      await expect(card.getByRole("checkbox")).toHaveCount(0);
      await expect(card.getByText("8 other checks passed")).toBeVisible();
      await expect(card.getByText("Building documentation…")).toBeHidden();
      await expect(card.getByText(/TS2307/).filter({ visible: true })).toHaveCount(1);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: join(directory, `closeout-decision-${scheme}-${width}.png`) });
      await card.getByText("Show full log", { exact: true }).click();
      await expect(card.getByText("Building documentation…")).toBeVisible();
      await card.getByText("Hide full log", { exact: true }).click();

      const posts: { path: string; body: unknown }[] = [];
      await page.route(/\/api\/(link-asks|execution-controls)$/, async (route) => {
        posts.push({
          path: new URL(route.request().url()).pathname,
          body: route.request().postDataJSON(),
        });
        await route.fulfill({ json: {} });
      });
      const reason = card.getByRole("textbox", { name: "Why bypass docs-site-check?" });
      const bypass = card.getByRole("button", { name: "Bypass and re-verify" });
      await expect(card.getByRole("textbox")).toHaveCount(1);
      await expect(card.getByRole("button")).toHaveCount(1);
      await bypass.click();
      await expect(card.getByRole("status")).toHaveText(
        "Write why the selected checks may be bypassed.",
      );
      expect(posts).toHaveLength(0);
      await reason.fill("The docs fix is tracked separately.");
      await card.getByRole("radio", { name: "Send guidance" }).check();
      await expect(card.getByRole("textbox")).toHaveCount(1);
      await expect(card.getByRole("button")).toHaveCount(1);
      await card
        .getByRole("textbox", { name: "Guidance for the agent" })
        .fill("Fix the missing module.");
      await card.getByRole("radio", { name: "Bypass" }).check();
      await expect(reason).toHaveValue("The docs fix is tracked separately.");
      await bypass.click();
      await expect(card.getByRole("status")).toHaveText("Decision sent.");
      expect(posts[0]).toEqual({
        path: "/api/link-asks",
        body: {
          questionId: "Q-50",
          decision: "approve",
          note: "",
          bypasses: [{ checkId: "docs-site-check", reason: "The docs fix is tracked separately." }],
        },
      });
      await card.getByRole("radio", { name: "Send guidance" }).check();
      await card.getByRole("textbox").fill("Fix the missing module.");
      await card.getByRole("button", { name: "Send guidance" }).click();
      await expect(card.getByRole("status")).toHaveText("Decision sent.");
      expect(posts[1]).toEqual({
        path: "/api/link-asks",
        body: { questionId: "Q-50", decision: "changes", note: "Fix the missing module." },
      });
      await card.getByRole("radio", { name: "Stop" }).check();
      await expect(card.getByRole("textbox")).toHaveCount(0);
      await expect(card.getByRole("button")).toHaveCount(1);
      await expect(card.getByText("Stop this item and keep its branch?")).toBeVisible();
      expect(posts).toHaveLength(2);
      await card.getByRole("button", { name: "Confirm stop" }).click();
      await expect(card.getByRole("status")).toHaveText("Item stopped.");
      expect(posts[2]).toEqual({
        path: "/api/execution-controls",
        body: { itemId: "ENG-103", action: "stop" },
      });
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.goto(`http://127.0.0.1:${server.port}/dashboard/`);
      await page.getByRole("link", { name: /^Review risk/ }).click();
      await expect(page).toHaveURL(/\/dashboard\/issues\/ENG-106#risk$/);
      const risk = page.locator("#risk");
      await expect(risk.getByRole("heading", { name: "Risk", exact: true })).toBeVisible();
      await expect(risk.getByText("src/auth/session.ts", { exact: true })).toBeVisible();
      await expect(risk.getByText("Closeout accepted c0ffee1: 9 checks passed.")).toBeVisible();
      await expect(risk.getByRole("button", { name: "Approve c0ffee1" })).toBeEnabled();
      await expect(risk.getByRole("button", { name: "Request changes" })).toBeEnabled();
      await risk.getByText("Stop", { exact: true }).click();
      await expect(risk.getByRole("button", { name: "Confirm stop" })).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({
        path: join(directory, `risk-card-${scheme}-${width}.png`),
        fullPage: true,
      });
      await page.goto(`http://127.0.0.1:${server.port}/dashboard/settings/merging`);
      const gate = page.locator("#merge-risk-gate");
      await expect(gate.getByRole("heading", { name: "High-risk approval" })).toBeVisible();
      await expect(gate).toContainText("Set PAWS_PUBLIC_URL to an https address.");
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await gate.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(directory, `risk-gate-settings-${scheme}-${width}.png`) });
      await page.close();
    }
  expect(errors).toEqual([]);
  console.log(`Link ask checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
