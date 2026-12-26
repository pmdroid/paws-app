import { chromium, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import { attemptsOf } from "../src/dashboard/src/client/closeout";
import type { StatusCheck, StatusItemRisk } from "../src/dashboard/src/contract";
import { fixtureProvider, fullStatusFixture } from "../src/dashboard/test/fixtures";
import { localSessionResponse } from "../test/local-session";

const directory = process.argv[2];
if (!directory) throw new Error("Provide a directory for the screenshots");
mkdirSync(directory, { recursive: true });

const full = fullStatusFixture();
const accepted = full.verdicts.find((entry) => entry.itemId === "ENG-101")!;
const blocked = full.verdicts.find((entry) => entry.itemId === "ENG-100")!;
const acceptedIssue = full.items.find((entry) => entry.id === accepted.itemId)!;
const blockedIssue = full.items.find((entry) => entry.id === blocked.itemId)!;
acceptedIssue.title = "Select agent profiles from repository configuration";
blockedIssue.title = "Dashboard closeout presentation";
acceptedIssue.pr = { number: 2907, url: "https://github.com/pmdroid/paws-app/pull/2907" };
acceptedIssue.links = acceptedIssue.links.filter((link) => !link.label.startsWith("PR #"));

const passed: StatusCheck[] = [
  "install",
  "lint",
  "format",
  "typecheck",
  "build-dashboard",
  "test",
  "links",
  "knip",
].map((id) => ({
  id,
  kind: id === "install" ? "setup" : "command",
  state: "passed",
  command: id === "install" ? "bun install --frozen-lockfile" : `bun run ${id}`,
  detail: null,
  elapsedMs: 7400,
  exitCode: 0,
  stdout: `${id} passed.\n`,
}));
const review: StatusCheck = {
  id: "independent-review",
  kind: "review",
  state: "passed",
  command: "",
  detail: null,
  elapsedMs: 636000,
};
const failure = "Review output unreadable: Invalid review findings: the reviewer returned no text.";
const failedReview = { ...review, state: "failed" as const, detail: failure };
const acceptedAttempt = attemptsOf(accepted)[0]!;
const blockedAttempt = attemptsOf(blocked)[0]!;
accepted.attempt = 5;
accepted.headSha = "797f9cd";
accepted.checks = [
  ...passed,
  { ...passed[1]!, id: "proof", command: "bun run verify:proof" },
  review,
];
accepted.attempts = Array.from({ length: 5 }, (_, i) => ({
  ...acceptedAttempt,
  startedAt: full.generatedAt,
  number: i + 1,
  headSha: i === 4 ? accepted.headSha : `b7e21a${i}`,
  round: 1,
  decision: i === 4 ? "accepted" : "rejected",
  checks: i === 4 ? accepted.checks : [...passed, failedReview],
}));
accepted.reviews = [
  {
    id: review.id,
    rounds: [
      {
        attempt: 5,
        headSha: accepted.headSha,
        baseSha: acceptedAttempt.baseSha!,
        failOn: "P1",
        findings: [
          {
            severity: "P2",
            location: "src/runner-models/index.ts:128",
            explanation:
              "Repository profile validation accepts the requested effort if any eligible runner supports it, but discards the compatible runner restriction.",
            evidence:
              "Runner selection receives the requested effort without the compatible runner set.",
            preExisting: false,
            blocking: false,
            since: null,
          },
        ],
        fixed: [],
      },
    ],
  },
];
blocked.headSha = "3744a8a";
blocked.attempt = 1;
blocked.decision = "blocked";
blocked.failingCheck = review.id;
blocked.summary = failure;
blocked.checks = [
  ...passed,
  failedReview,
  { ...review, id: "security-review", state: "pending", elapsedMs: null },
  ...["api-contract", "runner-protocol-strict"].map((id): StatusCheck => ({
    ...passed[1]!,
    id,
    kind: "rule",
  })),
];
blocked.attempts = [
  {
    ...blockedAttempt,
    headSha: blocked.headSha,
    decision: "blocked",
    checks: blocked.checks,
  },
];
const question = full.questions.find((entry) => entry.itemId === blocked.itemId)!;
question.kind = "exhausted";
question.title = "Decide how to continue after independent review failed";
question.body = "Review the failed independent review before continuing Closeout.";
const risk: StatusItemRisk = {
  tier: "normal",
  head: accepted.headSha,
  base: accepted.baseSha,
  classifiedAt: full.generatedAt,
  paths: [],
  securityReview: null,
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/session") return localSessionResponse("ui-fixture");
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
    return (
      (await handleStatusRequest(request, {
        provider: fixtureProvider({ ...full, risk: path.endsWith(accepted.itemId) ? risk : null }),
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
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: "light" });
    page.on("pageerror", (error) => errors.push(error.message));
    const section = page.getByRole("region", { name: "Closeout", exact: true });
    const summary = section.locator("[data-closeout-summary]");
    const logs = section.locator(".closeout-log");
    const chip = (id: string) =>
      section.locator(`[data-action="toggle-check"][data-check="${id}"]`);
    const fits = () =>
      expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);

    await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/${blocked.itemId}`);
    await expect(summary).toHaveText("Blocked at 3744a8a · round 1 of 3");
    await expect(page.locator(".issue-blocking")).toContainText(failure);
    await expect(
      page.locator(".issue-blocking").getByRole("link", { name: "Review decision" }),
    ).toHaveAttribute("href", "#issue-questions");
    await expect(section.getByRole("link", { name: "Review decision" })).toBeVisible();
    await expect(chip("independent-review")).toHaveAttribute("aria-expanded", "true");
    await expect(chip("security-review")).toHaveAttribute("aria-expanded", "true");
    await expect(chip("lint")).toHaveAttribute("aria-expanded", "false");
    const empty = logs.filter({ hasText: "No output." }).first();
    await expect(empty.locator("summary")).toHaveText("Logs · No output.");
    await expect(empty.locator(".out")).toHaveCount(0);
    await fits();
    await page.screenshot({ path: join(directory, `blocked-${width}.png`) });
    await empty.locator("summary").press("Enter");
    await expect(empty.getByRole("button", { name: "stderr" })).toBeVisible();

    await page.goto(`http://127.0.0.1:${server.port}/dashboard/issues/${accepted.itemId}`);
    await expect(summary).toHaveText("Accepted at 797f9cd · round 1 of 3 · attempt 5");
    await expect(section.getByRole("link", { name: "PR #2907" })).toBeVisible();
    await expect(section.getByRole("button", { name: "Attempt 5, accepted" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(section.locator(".review-finding")).toHaveCount(1);
    await expect(section.locator(".closeout-check-panel")).toHaveCount(0);
    await fits();
    await page.screenshot({ path: join(directory, `accepted-${width}.png`) });

    await section.getByRole("button", { name: "Attempt 2, failed" }).press("Enter");
    await expect(summary).toHaveText("Rejected at b7e21a1 · round 1 of 3 · attempt 2");
    await expect(chip("independent-review")).toHaveAttribute("aria-expanded", "true");
    await chip("lint").press("Enter");
    await expect(chip("lint")).toHaveAttribute("aria-expanded", "true");
    await expect(chip("lint")).toBeFocused();
    const lint = section.locator("#check-2-lint-log");
    await lint.locator("summary").press("Enter");
    await expect(lint.locator('[aria-label="stdout"]')).toHaveText("lint passed.");
    await lint.getByRole("button", { name: "stderr" }).press("Enter");
    await expect(lint.getByText("No output.")).toBeVisible();
    await section.getByRole("button", { name: "Risk: normal" }).press("Enter");
    await expect(section.locator("#risk-tier")).toBeVisible();
    await page.goto(
      `http://127.0.0.1:${server.port}/dashboard/issues/${blocked.itemId}#check=1/api-contract`,
    );
    await expect(section.getByRole("button", { name: "Rules: 2 ran" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(section.locator("#check-1-api-contract-out")).toBeVisible();
    await page.close();
  }
  expect(errors).toEqual([]);
  console.log(`Closeout section checks passed. Screenshots in ${directory}`);
} finally {
  await browser.close();
  server.stop(true);
}
