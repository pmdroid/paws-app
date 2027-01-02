import { chromium, expect, type Locator, type Route } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleStatusRequest } from "../src/dashboard";
import {
  fixtureProvider,
  fullStatusFixture,
  issueResource,
  workStep,
} from "../src/dashboard/test/fixtures";
import decisions from "../test/dashboard-screens/issue-decision";
import closeout from "../test/dashboard-screens/issue-closeout";
import { localSessionResponse } from "../test/local-session";

const out = process.argv[2];
if (!out) throw new Error("Provide an output directory");
mkdirSync(out, { recursive: true });
const snapshot = fullStatusFixture();
const id = "ENG-103";
const run = snapshot.runs.find((r) => r.itemId === id)!;
const prompt = "Which format should the export use?";
const explanation = "CSV works in a spreadsheet. JSON preserves the original field types.";
const question = {
  ...snapshot.questions[0]!,
  id: "Q-choice",
  itemId: id,
  runId: run.id,
  title: `${prompt} ${explanation}`,
  body: `${prompt} ${explanation}`,
  context: "The report contains nested fields.",
  options: ["CSV", "JSON"],
  recommendedOption: 0,
  answerable: true,
};
snapshot.questions = [question];
const detail = issueResource(snapshot, id);
detail.statusParts.detail = question.body;
detail.statusParts.steps = [
  workStep({
    id: "implement",
    title: "Implementation",
    means: "person",
    line: "Waiting for input",
  }),
];
detail.request = {
  description: "Let the user download a report.",
  acceptanceCriteria: "The export must include a header.",
};
detail.costItemId = "work-103";
detail.risk = {
  tier: null,
  head: null,
  base: null,
  classifiedAt: null,
  paths: [],
  securityReview: null,
};

detail.session = {
  messageItemId: id,
  pawsOnly: false,
  tracker: "Issue tracker",
  mirrorQuestions: false,
  activities: [
    {
      at: snapshot.generatedAt,
      kind: "thought",
      pawsUpdate: true,
      body: "Running codex exec review of 962c93d..f3dcbfa.",
    },
    {
      at: snapshot.generatedAt,
      kind: "action",
      personMessage: true,
      message: { name: "Sam", text: "Export it.", queued: false },
      body: "Sam sent a message: Export it.",
    },
  ],
  questions: [],
};
const activity = detail.runs.find((r) => r.id === run.id)!.activity;
activity.push(
  { at: snapshot.generatedAt, kind: "thought", text: "I checked both formats." },
  { at: snapshot.generatedAt, kind: "tool", text: "Read export.ts\n17 lines" },
);
const provider = fixtureProvider(snapshot);
const checks = closeout.find((screen) => screen.name === "issue-closeout-closeout-detailed")!;
// Why: Exercise automatic tab selection without the screenshot’s tab override.
const checksPath = checks.path.split("#")[0]!;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/auth/session") return localSessionResponse("test-only");
    if (path === "/api/execution-controls")
      return Response.json({ available: true, actions: ["stop"] });
    if (path === "/api/runners")
      return Response.json({ setupRequired: false, workspaceReady: true, runners: [] });
    if (path === "/api/issues/" + id) return Response.json(detail);
    if (path === "/api" + checksPath) {
      const data = structuredClone(checks.api![path]) as typeof detail;
      const check = data.verdicts.flatMap((v) => v.checks).find((c) => c.state === "running")!;
      data.generatedAt = new Date().toISOString();
      check.command = "bun test";
      check.liveTail =
        Array.from({ length: 4096 }, (_, i) =>
          i === 720 ? "(fail) writes the archive" : "(pass) export " + i,
        ).join("\n") + "\n(pass) export 4096";
      return Response.json(data);
    }
    return (
      (await handleStatusRequest(req, { provider, csrfToken: "test-only" })) ??
      new Response(null, { status: 404 })
    );
  },
});
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
});
try {
  for (const width of [1440, 390, 1920]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const answers: unknown[] = [];
    const messages: unknown[] = [];
    await page.route("**/api/questions/answer", (route) => {
      answers.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/session/messages", (route) => {
      messages.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, queued: true }, status: 202 });
    });
    const base = "http://127.0.0.1:" + server.port + "/dashboard";
    const uploads: string[] = [];
    await page.route("**/api/work/files?item=work-103", (route) => {
      if (route.request().method() === "POST") uploads.push(route.request().postData() ?? "");
      return route.fulfill({
        json: {
          canAdd: true,
          reason: null,
          limits: { maxFileBytes: 10485760, maxFiles: 10, maxBytes: 15728640, types: "Text files" },
          inputs: [],
          outputs: [],
        },
      });
    });
    await page.addInitScript(() =>
      localStorage.setItem('paws.issueViewMode.["workspace","owner"]', "simple"),
    );
    await page.goto(base + "/issues/ENG-103#issue-questions");
    await expect(page.locator('.issue-layout[data-issue-view="detailed"]')).toBeVisible();
    await expect(page.locator("#issue-view-toggle")).toHaveCount(0);
    const chat = page.locator(".issue-chat");
    const issue = page.locator("#issue-tab-issue");
    const transcript = page.locator("#issue-tab-transcript");
    const artifacts = page.locator("#issue-tab-artifacts");
    await expect(issue).toHaveAttribute("aria-selected", "true");
    await expect(chat).toHaveCount(0);
    const card = page.locator("#issue-questions");
    await expect(card.getByText(prompt, { exact: true })).toBeVisible();
    await expect(page.locator(".work-progress")).not.toContainText(prompt);
    const context = card.locator(".issue-ask-background summary");
    const why = card.getByText(explanation, { exact: true });
    await expect(why).toBeHidden();
    expect((await card.getByRole("radio", { name: "JSON" }).boundingBox())!.y).toBeLessThan(
      (await context.boundingBox())!.y,
    );
    await context.press("Enter");
    await expect(why).toBeVisible();
    await expect(card.getByText(question.context)).toBeVisible();
    await expect(card.getByRole("radio", { name: /CSV/ })).toBeChecked();
    const title = page.locator(".issue-headline .issue-title");
    const typeThroughRefresh = async (field: Locator, text: string) => {
      const endpoint = "**/api" + new URL(page.url()).pathname.slice("/dashboard".length);
      const original = await title.innerText();
      const update = async (route: Route) => {
        const response = await route.fetch();
        const data = await response.json();
        data.issue.title = original + " updated";
        await route.fulfill({ response, json: data });
      };
      await field.fill(text.slice(0, 2) + text.slice(3));
      const editor = await field.elementHandle();
      await field.evaluate((node: HTMLInputElement | HTMLTextAreaElement) => {
        node.setSelectionRange(2, 2);
        node.addEventListener("blur", () => (node.dataset.blurred = "true"), { once: true });
      });
      await page.route(endpoint, update);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(title).toHaveText(original + " updated");
      await page.unroute(endpoint, update);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(title).toHaveText(original);
      expect(
        await editor.evaluate(
          (node) => node === document.activeElement && !node.hasAttribute("data-blurred"),
        ),
      ).toBe(true);
      await page.keyboard.insertText(text[2]!);
      await expect(field).toHaveValue(text);
    };
    const topbar = page.locator(".ds-topbar");
    expect((await title.boundingBox())!.y).toBeGreaterThanOrEqual(
      (await topbar.boundingBox())!.height,
    );

    const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
    if (width > 1050) {
      await click("Expand menu");
      await expect(
        page.getByRole("navigation", { name: "Main navigation" }).getByText("Questions"),
      ).toHaveCount(0);
      await click("Collapse menu");
      await expect(page.locator("#issue-rail-toggle")).toHaveCount(0);
    }
    if (width === 390) {
      const stop = topbar.locator("#execution-controls summary");
      await expect(stop).toHaveText("Stop agent");
      await expect(topbar.getByRole("button", { name: "Details" })).toBeVisible();
      await expect(page.locator(".issue-headline .issue-intro-actions")).toHaveCount(0);
      const before = await title.boundingBox();
      await stop.click();
      const confirm = topbar.getByRole("button", { name: "Confirm stop" });
      await expect(confirm).toBeVisible();
      expect(await title.boundingBox()).toEqual(before);
      await page.keyboard.press("Escape");
      await expect(confirm).toBeHidden();
      await expect(stop).toBeFocused();
      const stages = page.getByRole("button", { name: "Issue stages" });
      await expect(page.locator("#issue-stages")).toBeHidden();
      await stages.press("Enter");
      await expect(page.locator("#issue-stages")).toBeVisible();
      await expect(stages).toBeFocused();
      await stages.press("Space");
      await expect(page.locator("#issue-stages")).toBeHidden();
    }
    if (width <= 1050) await click("Details");
    await expect(page.locator("#issue-details")).toBeVisible();
    if (width <= 1050) {
      await expect(page.getByRole("dialog", { name: "Issue details" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("#issue-details")).toBeHidden();
      await expect(page.getByRole("button", { name: "Details", exact: true })).toBeFocused();
    }
    await expect(page.getByRole("heading", { name: "Issue description" })).toHaveCount(0);
    await expect(page.locator("#issue-description")).toBeVisible();
    await expect(page.locator("#issue-description")).toContainText(
      "The export must include a header.",
    );
    await issue.press("ArrowRight");
    await expect(transcript).toBeFocused();
    await expect(transcript).toHaveAttribute("aria-selected", "true");
    await expect(card).toHaveCount(0);
    await expect(chat.getByText("Read export.ts")).toHaveCount(0);
    await expect(chat.getByText("I checked both formats.")).toBeVisible();
    await click("Filter transcript");
    const paws = page.getByLabel("Paws updates", { exact: true });
    const review = chat.getByText("Codex review started");
    await expect(review).toBeVisible();
    const author = chat.locator(".issue-paws-update > b").first();
    expect(
      await author.evaluate(
        (el) => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)),
      ),
    ).toBe(true);
    await paws.uncheck();
    await expect(review).toHaveCount(0);
    await expect(chat.getByText("Export it.")).toBeVisible();
    await paws.check();
    await expect(review).toBeVisible();
    await page.getByLabel("Tool calls", { exact: true }).check();
    await expect(chat.getByText("Read export.ts")).toBeVisible();
    await click("Show all");
    await click("Agent only");
    await expect(chat.getByText("Export it.")).toHaveCount(0);
    await expect(review).toHaveCount(0);
    await expect(chat.getByText("I checked both formats.")).toBeVisible();
    await expect(chat.getByText("Read export.ts")).toHaveCount(0);
    await click("Conversation");
    await expect(review).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#transcript-options")).toBeHidden();
    await expect(chat.getByText("Read export.ts")).toHaveCount(0);

    await expect(page.getByRole("heading", { name: "Agent transcript" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Expand transcript" })).toHaveCount(0);
    await expect(page.locator("#issue-description")).toHaveCount(0);
    await issue.click();
    await page.keyboard.press("t");
    await expect(transcript).toHaveAttribute("aria-selected", "true");
    const message = page.locator("#issue-steer-message");
    if (width === 390) {
      await page.setViewportSize({ width, height: 640 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(page.locator(".issue-steer-box")).toBeInViewport({ ratio: 1 });
      await transcript.press("ArrowLeft");
      await expect(card.getByText(prompt)).toBeInViewport({ ratio: 1 });
      await expect(chat).toHaveCount(0);
      await transcript.click();
      await page.setViewportSize({ width, height: 900 });
    }
    await typeThroughRefresh(message, "Include a test.");
    await message.press("Enter");
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0]).toMatchObject({ itemId: id, message: "Include a test." });
    await expect(page.locator(".issue-steer-notice")).toHaveText("Queued");
    await expect(message).toHaveValue("");
    await issue.click();
    await expect(card).toBeVisible();
    await expect(why).toBeVisible();
    await context.press("Space");
    await expect(why).toBeHidden();
    expect(answers).toEqual([]);
    await card.getByRole("radio", { name: "Other…" }).check();
    const custom = card.getByRole("textbox");
    await typeThroughRefresh(custom, "Use a TSV file.");
    await artifacts.click();
    const picker = page.locator('input[type="file"][name="file"]');
    await expect(page.locator("#issue-work-files")).toHaveText("No artifacts yet.");
    await expect(picker).toHaveCount(0);
    expect(uploads).toHaveLength(0);
    const history = page.getByRole("tab", { name: "Run history" });
    await artifacts.press("End");
    await expect(history).toBeFocused();
    await expect(history).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('#issue-details [data-issue-dialog="issue-history"]')).toHaveCount(0);
    await expect(page.locator("#issue-history .history-list")).toBeVisible();
    await expect(page.getByRole("heading", { name: "History", exact: true })).toHaveCount(0);
    await expect(page.getByText(/Every event/)).toHaveCount(0);
    const risk = page.locator("#issue-history #risk-tier");
    await expect(risk.locator("summary")).toContainText("Not classified");
    await expect(risk.locator("p").first()).toBeHidden();
    await risk.locator("summary").click();
    await expect(risk.locator("p").first()).toBeVisible();
    await risk.locator("summary").click();
    const events = page.locator(".history-list > li summary").first();
    await events.click();
    const log = page.locator("#issue-history [data-log]");
    await expect(log.locator(".tx").first()).toContainText("Read export.ts");
    await expect(log).toHaveJSProperty("scrollTop", 0);
    await events.click();
    await expect(
      page.locator(
        "#issue-details :is(.issue-run-meta, .issue-rail-usage, .issue-meter, #issue-costs)",
      ),
    ).toHaveCount(0);
    const runDetails = page.locator("#issue-history #issue-run-properties");
    await runDetails.locator(":scope > summary").press("Enter");
    await expect(runDetails.locator("dl")).toContainText("Runner");
    await expect(page.locator("#issue-questions")).toHaveCount(0);
    await page.screenshot({ path: join(out, `history-${width}.png`) });
    await history.press("Home");
    await expect(custom).toHaveValue("Use a TSV file.");
    await click("Submit answer");
    await expect.poll(() => answers.length).toBe(1);
    expect(answers[0]).toEqual({ questionId: question.id, answer: "Use a TSV file." });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: join(out, `pending-${width}.png`) });
    const standalone = structuredClone(detail);
    delete standalone.issue.source;
    delete standalone.issue.origin;
    standalone.session = { pawsOnly: true, mirrorQuestions: false, activities: [], questions: [] };
    await page.route("**/api/issues/ENG-103", (route) => route.fulfill({ json: standalone }));
    await page.goto(base + "/issues/ENG-103#artifacts");
    await page.reload();
    await picker.setInputFiles({
      name: "example.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("sample"),
    });
    await expect(page.locator("[data-chosen-files]")).toHaveText("example.txt");
    await transcript.click();
    await click("Filter transcript");
    await click("Show all");
    await page.keyboard.press("Escape");
    await artifacts.click();
    await expect(page.locator("[data-chosen-files]")).toHaveText("example.txt");
    await click("Attach");
    await expect(page.locator("[data-work-files-status]")).toHaveText("Attached 1 file.");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toContain("example.txt");
    await page.unroute("**/api/issues/ENG-103");
    await page.goto(base + checksPath);
    await expect(page.locator("#issue-tab-checks")).toHaveAttribute("aria-selected", "true");
    const logs = page.locator(".work-evidence #issue-closeout");
    await expect(logs).toContainText("Running");
    await expect(page.locator("#issue-details #issue-closeout")).toHaveCount(0);
    await expect(page.locator(".issue-conversation #issue-closeout")).toHaveCount(0);
    await expect(logs.locator("#issue-closeout-body")).toBeVisible();
    await expect(logs.getByText("Closeout checks", { exact: true })).toHaveCount(0);
    await expect(logs.locator(".issue-attempt")).toHaveText("Attempt 1 of 3");
    await expect(logs.locator(".attempt-bars > span")).toHaveCount(3);
    await expect(logs.locator(".attempt-bars > span").first()).toHaveClass("current");
    await expect(
      page.locator(".work-evidence > .issue-checks + .issue-setup:not([open])"),
    ).toHaveCount(1);
    await expect(logs.getByText("Reused from agent", { exact: true })).toHaveCount(1);
    const earlier = page.locator("#issue-agent-checks");
    await expect(earlier.locator(".issue-fold")).toHaveCount(2);
    await expect(earlier.locator("summary").filter({ hasText: "install" })).toHaveCount(0);
    const agentToggle = page.locator("#issue-setup-toggle");
    await expect(agentToggle).toContainText("2 of 2 passed");
    await agentToggle.click();
    const lint = earlier.locator(".issue-fold").filter({ hasText: "lint" });
    await lint.locator("summary").click();
    await expect(lint.locator(".check-terminal .output-command")).toHaveText("$ bun run lint");
    await expect(lint.locator("pre")).toHaveText("No warnings");
    await lint.locator('[data-stream="stderr"]').click();
    await expect(lint.locator("pre")).toHaveText("Lint complete");
    await agentToggle.click();
    const runningCheck = logs.locator('[data-check-progress="running"] > summary');
    await expect(
      runningCheck.locator('.check-duration [data-closeout-clock="elapsed"]'),
    ).toHaveCount(1);
    const liveLog = logs.locator(
      '[data-check-progress="running"] > .issue-fold-body > .check-terminal',
    );
    await expect(liveLog.locator(".output-command")).toHaveText("$ bun test");
    await expect(liveLog.getByRole("progressbar")).toBeVisible();
    const runningHeader = (await runningCheck.boundingBox())!;
    const liveBox = (await liveLog.boundingBox())!;
    expect(Math.abs(liveBox.y - runningHeader.y - runningHeader.height)).toBeLessThan(1);
    await expect(page.locator(".work-evidence > .issue-checks").first()).toHaveCSS(
      "border-top-width",
      "0px",
    );
    await runningCheck.click();
    await expect(logs.locator('.check-reader[data-live="true"]')).toHaveCount(0);
    await expect(logs.locator("#issue-closeout-body")).toBeVisible();
    await runningCheck.click();
    const reader = logs.locator(".check-reader");
    await expect(reader.locator("[data-line]")).toHaveCount(150);
    const progress = logs.getByRole("progressbar", { name: "Running tests" });
    await expect(progress).toBeVisible();
    expect(await progress.getAttribute("aria-valuenow")).toBeNull();
    await expect(logs.locator(".check-counts")).toHaveCount(0);
    await reader.getByRole("button", { name: "Pause" }).click();
    await reader.getByRole("button", { name: "Previous lines" }).click();
    await expect(reader.locator("[data-line]").first()).toHaveAttribute("data-line", "3798");
    await reader.getByRole("button", { name: /Jump to failure/ }).click();
    await expect(reader.locator("[data-line]").first()).toHaveAttribute("data-line", "721");
    const search = reader.getByRole("searchbox");
    const clearSearch = reader.getByRole("button", { name: "Clear search" });
    await typeThroughRefresh(search, "archive");
    await expect(reader.locator("mark")).toHaveText(/archive/i);
    await expect(reader.locator("[data-line]")).toHaveCount(1);
    await expect(reader.locator("[data-line]")).toHaveAttribute("data-line", "721");
    await search.press("Escape");
    await expect(reader.locator("[data-line]").first()).toHaveAttribute("data-line", "721");
    await expect(reader.locator("[data-follow-status]")).toHaveText("Paused");
    await reader.getByRole("button", { name: /Latest/ }).click();
    await search.fill("[missing.*");
    await expect(reader.locator("pre")).toHaveText("No matching lines");
    await clearSearch.click();
    await expect(search).toBeFocused();
    await expect(reader.locator("[data-follow-status]")).toHaveText("Live");
    await expect(search).toHaveValue("");
    await expect(reader.locator("[data-line]").last()).toHaveAttribute("data-line", "4097");
    await page.screenshot({ path: join(out, `checks-${width}.png`) });
    const reused = logs.locator("summary").filter({ hasText: "Reused from agent" });
    await reused.click();
    await expect(logs.locator("details.issue-fold[open]")).toHaveCount(1);
    await expect(runningCheck).toHaveAttribute("data-open", "false");
    await expect(reused).toHaveAttribute("data-open", "true");
    const header = (await reused.boundingBox())!;
    const logBox = (await logs.locator(".check-terminal").boundingBox())!;
    expect(Math.abs(logBox.y - header.y - header.height)).toBeLessThan(1);
    await runningCheck.click();
    await expect(logs.locator("details.issue-fold[open]")).toHaveCount(1);
    await issue.click();
    await page.locator("#issue-tab-checks").click();
    await expect(logs.locator("#issue-closeout-body")).toBeVisible();
    await expect(page.locator("#issue-details #issue-closeout")).toHaveCount(0);
    const failed = structuredClone(checks.api!["/api" + checksPath]) as typeof detail;
    const test = failed.verdicts.flatMap((v) => v.checks).find((c) => c.state === "running")!;
    test.state = "failed";
    test.command = "bun run typecheck";
    delete test.liveTail;
    test.stdout = "PASS setup\n";
    test.stderr = "running\n".repeat(300) + "FAIL export\nExpected: csv\nReceived: json\n";
    const verdict = failed.verdicts.find((entry) => entry.checks.includes(test))!;
    verdict.attempt = 2;
    verdict.attempts = [1, 2].map((number) => ({
      number,
      decision: "rejected",
      startedAt: failed.generatedAt,
      baseSha: verdict.baseSha,
      headSha: verdict.headSha,
      policyDigest: null,
      checks: number === 2 ? verdict.checks : [{ ...test, id: "earlier-test" }],
    }));
    await page.route("**/api" + checksPath, (route) => route.fulfill({ json: failed }));
    await page.route("**/api" + checksPath + "/attempts/*/checks/*/log", (route) =>
      route.fulfill({
        json: {
          generatedAt: failed.generatedAt,
          stdout: test.stdout,
          stderr: test.stderr,
          truncated: false,
          fullPath: null,
        },
      }),
    );
    await page.reload();
    const attempts = logs.getByRole("combobox", { name: "Check attempt" });
    await expect(attempts).toHaveValue("2");
    await expect(attempts.locator("option")).toHaveText(["Attempt 1 of 3", "Attempt 2 of 3"]);
    await attempts.selectOption("1");
    await expect(logs.locator(".attempt-bars > span").first()).toHaveClass("current");
    await expect(logs.getByText("earlier-test", { exact: true })).toBeVisible();
    await attempts.selectOption("2");
    await expect(logs.locator(".attempt-bars > span").nth(1)).toHaveClass("current");
    const terminal = logs.locator(".check-terminal");
    await expect(terminal.locator(".output-command + pre")).toBeVisible();
    await expect(terminal.locator(".output-command")).toHaveText("$ bun run typecheck");
    const stdout = terminal.getByRole("button", { name: /^stdout/ });
    const stderr = terminal.getByRole("button", { name: /^stderr/ });
    await expect(stderr).toHaveAttribute("aria-pressed", "true");
    await expect(reader.locator("[data-line]").first()).toHaveText("FAIL export");
    await search.fill("expected:");
    await expect(reader.locator("mark")).toHaveText("Expected:");
    await expect(reader.locator("[data-range]")).toHaveText("1 matching line");
    const field = reader.locator(".reader-search");
    expect(await field.evaluate((element) => element.clientHeight)).toBeLessThanOrEqual(36);
    await stdout.press("Enter");
    await expect(terminal.locator(".output-command")).toHaveText("$ bun run typecheck");
    await expect(terminal.locator("pre")).toHaveText("PASS setup");
    await search.fill("setup");
    await expect(reader.locator("mark")).toHaveText("setup");
    await clearSearch.click();
    await expect(terminal.locator("pre")).toHaveText("PASS setup");
    await stderr.press("Enter");
    await expect(search).toHaveValue("expected:");
    await search.fill("");
    await expect(reader.locator("[data-line]").first()).toHaveAttribute("data-line", "301");
    await search.fill("json");
    await reader.getByRole("button", { name: "Jump to failure" }).click();
    await expect(reader.locator("[data-line]").first()).toHaveAttribute("data-line", "301");
    await expect(terminal.getByRole("button", { name: "Wrap lines" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.screenshot({ path: join(out, `failed-${width}.png`) });
    const rounds = decisions.find((screen) => screen.name === "issue-decision-rounds-detailed")!;
    await page.route("**/api/issues/ENG-103", (route) =>
      route.fulfill({ json: rounds.api!["/api/issues/ENG-103"] }),
    );
    await page.goto(base + rounds.path);
    const decision = page.locator("#review-rounds");
    await expect(decision.getByRole("heading")).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".work-progress a")).toHaveCount(0);
    const stepToggle = page.getByRole("button", { name: "Issue stages" });
    await expect(stepToggle).toHaveAttribute("aria-expanded", "false");
    await stepToggle.click();
    await expect(page.locator("#issue-stages strong")).toHaveText("The fixes need another look.");
    await stepToggle.click();
    if (width === 390) await page.setViewportSize({ width: 320, height: 640 });
    await expect(decision.getByRole("button", { name: "Rethink approach" })).toBeInViewport({
      ratio: 1,
    });
    await expect(page.locator("#issue-stages")).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: join(out, `decision-${page.viewportSize()!.width}.png`) });
    expect(errors).toEqual([]);
    await page.close();
    console.log(`Issue detail passed at ${width}px`);
  }
} finally {
  await browser.close();
  server.stop(true);
}
