import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadSettings,
  resolveBriefTemplate,
  useMemorySettings,
  writeBriefTemplates,
} from "../src/config";
import {
  previewBriefValues,
  FakeClock,
  defaultBriefTemplate,
  renderBriefTemplate,
  renderWorkContext,
} from "../src/core";
import { handleBriefSettingsRequest } from "../src/settings";
import { createFakeTracker } from "../src/linear";
import { ensureLinearSessionSteps, JobLoop, OutboxDispatcher } from "../src/db";
import { Orchestrator } from "../src/loop";
import { insertWorkItemSteps } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const issue = {
  source: "linear" as const,
  issueId: "id",
  identifier: "PAS-1",
  title: "Title",
  description: "Text {{conversation}}",
  acceptanceCriteria: "Criteria",
};
const input = {
  brief: { issue, epic: null },
  projectOverview: "Overview",
  userUpdates: ["Update"],
  taskContext: "Task",
  sessionContext: "Session",
  activities: [{ text: "Hello" }],
};

describe("brief templates", () => {
  test("default preserves the original work context bytes", () => {
    const expected = [
      `Task brief\n\nUse the issue description and acceptance criteria as the task requirements. The delegation provides context for this child, not additional work items.\n\nIssue: PAS-1: Title\n\nSource: linear; issue ID: id\n\nDescription (including acceptance criteria in the source body):\nText {{conversation}}\n\nAcceptance criteria:\nCriteria`,
      "Overview",
      "User update:\nUpdate",
      "Task",
      "Session",
      `Immutable Linear conversation history:\n${JSON.stringify(input.activities)}`,
    ].join("\n\n");
    expect(renderWorkContext(defaultBriefTemplate(), input)).toBe(expected);
  });
  test("empty sections collapse and issue text remains data", () => {
    expect(
      renderBriefTemplate(
        "{{issue.description}}\n\n{{parent}}\n\nEnd",
        previewBriefValues({ issue, parent: null, projectOverview: "Overview" }),
      ),
    ).toBe("Text {{conversation}}\n\nEnd");
  });
  test("a custom template renders the project context once, after the issue", () => {
    expect(
      renderWorkContext(
        "{{issue.description}}\n\n{{project_overview}}\n\n{{project_overview}}\n\nAgain {{project_overview}}",
        input,
      ),
    ).toBe("Text {{conversation}}\n\nOverview\n\nAgain ");
  });
  test("the saved workspace template resolves on each read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brief-test-"));
    try {
      const path = dir;
      useMemorySettings(path);
      await writeBriefTemplates(path, { template: "First" });
      expect(resolveBriefTemplate(loadSettings(path))).toBe("First");
      await writeBriefTemplates(path, { template: "Second" });
      expect(resolveBriefTemplate(loadSettings(path))).toBe("Second");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("preview renders live history or samples and rejects unknown placeholders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brief-api-"));
    const { db, close } = await tempStore();
    const clock = new FakeClock(1);
    const orchestrator = new Orchestrator({
      store: db,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: dir,
    });
    try {
      await db.run(function* (q) {
        yield* ensureLinearSessionSteps(q, { sessionId: "session" });
        yield* insertWorkItemSteps(q, "PAS-2");
        yield* q.exec(q.orm.update(q.t.workItem).set({ sessionKey: "session" }));
        yield* q.exec(
          q.orm.insert(q.t.linearTurn).values({
            eventKey: "reply",
            sessionId: "session",
            itemId: "PAS-2",
            state: "applied",
            body: "Keep the old format.",
            payload: {},
            createdAtMs: 1,
            receivedAt: 1,
          }),
        );
        yield* q.exec(
          q.orm.insert(q.t.linearActivitySnapshot).values({
            id: "response",
            sessionId: "session",
            createdAt: "2026-12-05",
            snapshot: { content: { type: "response", body: "I checked the format." } },
          }),
        );
      });
      const fake = createFakeTracker([
        {
          linearIssueId: "parent",
          identifier: "PAS-2",
          title: "Parent",
          description: "Parent context",
          subIssues: [
            {
              linearIssueId: "child",
              identifier: "PAS-1",
              title: "Child",
              description: "Issue {{conversation}}",
            },
          ],
        },
      ]);
      fake.briefParents.set("child", "parent");
      fake.projectOverviews.set("child", { name: "Project", content: "Project context" });
      const options = {
        home: dir,
        csrfToken: "token",
        readIssue: (identifier: string, signal: AbortSignal) =>
          fake.readBriefIssue(identifier, { signal }),
        readRunValues: (identifier: string) => orchestrator.readRunValues(identifier),
      };
      const request = (path: string, body: unknown) =>
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "x-paws-csrf": "token", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const invalid = await handleBriefSettingsRequest(
        request("/api/settings/brief/preview", {
          template: "{{bad}}",
          identifier: "PAS-1",
        }),
        options,
      );
      expect(invalid?.status).toBe(400);
      expect(await invalid?.text()).toContain("bad");
      const preview = await handleBriefSettingsRequest(
        request("/api/settings/brief/preview", {
          template:
            "{{issue.description}}\n\n{{parent}}\n\n{{project_overview}}\n\n{{user_updates}}",
          identifier: "PAS-1",
        }),
        options,
      );
      expect(preview?.status).toBe(200);
      const result = (await preview!.json()) as {
        text: string;
        live: boolean;
        total: number;
        sections: { name: string; characters: number }[];
      };
      expect(result.text).toContain("Issue {{conversation}}");
      expect(result.text).toContain("Delegation context: PAS-2: Parent");
      expect(result.text).toContain("Project overview: Project\n\nProject context");
      expect(result.text).toContain("[Sample] User update:");
      expect(result.live).toBe(false);
      expect(result.total).toBe(result.text.length);
      expect(
        result.sections.find((section) => section.name === "parent")?.characters,
      ).toBeGreaterThan(0);
      const live = await handleBriefSettingsRequest(
        request("/api/settings/brief/preview", {
          template: defaultBriefTemplate(),
          identifier: "PAS-2",
        }),
        options,
      );
      const liveResult = (await live!.json()) as { live: boolean; samples: object; text: string };
      expect(liveResult.live).toBe(true);
      expect(liveResult.samples).toEqual({});
      expect(liveResult.text).toContain("User update:\nKeep the old format.");
      expect(liveResult.text).toContain("I checked the format.");
      const missing = await handleBriefSettingsRequest(
        request("/api/settings/brief/preview", {
          template: "{{issue.title}}",
          identifier: "PAS-3",
        }),
        options,
      );
      expect(missing?.status).toBe(404);
      expect(fake.briefReads).toEqual(["PAS-1", "PAS-3"]);
    } finally {
      await orchestrator.shutdown();
      await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("save and reset templates with origin, CSRF and audit guards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brief-settings-"));
    try {
      const audit: string[] = [];
      const options = {
        home: dir,
        csrfToken: "token",
        repos: ["a/b"],
        audit: async (action: string, subject: string) => {
          audit.push(`${action}: ${subject}`);
        },
      };
      useMemorySettings(options.home);
      const put = (body: unknown, token = "token", origin = "http://localhost") =>
        handleBriefSettingsRequest(
          new Request("http://localhost/api/settings/brief", {
            method: "PUT",
            headers: { origin, "x-paws-csrf": token, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
          options,
        );
      expect((await put({ template: "Workspace" }, "wrong"))?.status).toBe(403);
      expect((await put({ template: "Workspace" }, "token", "https://evil.example"))?.status).toBe(
        403,
      );
      expect((await put({ template: "{{unknown}}" }))?.status).toBe(400);
      expect((await put({ template: "" }))?.status).toBe(400);
      const saved = await put({ template: "Workspace" });
      expect(saved?.status).toBe(200);
      expect(Object.keys((await saved!.json()) as object).sort()).toEqual([
        "defaultTemplate",
        "placeholders",
        "template",
      ]);
      expect(resolveBriefTemplate(loadSettings(options.home))).toBe("Workspace");
      expect((await put({ template: null }))?.status).toBe(200);
      expect(resolveBriefTemplate(loadSettings(options.home))).toBeNull();
      expect(audit).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
