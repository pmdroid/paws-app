import { fixtureRepositoryConfig } from "./fixture-agents";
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
import { FakeClock, defaultBriefTemplate, renderWorkContext } from "../src/core";
import { handleBriefSettingsRequest } from "../src/settings";
import { eq } from "drizzle-orm";
import { JobLoop, OutboxDispatcher } from "../src/db";
import { Orchestrator } from "../src/loop";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { startTestWork, testIssue } from "./start-work";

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
      `Immutable conversation history:\n${JSON.stringify(input.activities)}`,
    ].join("\n\n");
    expect(renderWorkContext(defaultBriefTemplate(), input)).toBe(expected);
  });
  test("empty sections collapse and issue text remains data", () => {
    expect(renderWorkContext("{{issue.description}}\n\n{{parent}}\n\nEnd", input)).toBe(
      "Text {{conversation}}\n\nEnd",
    );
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
  test("preview renders the values of a work item and rejects unknown placeholders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brief-api-"));
    const { db, close } = await tempStore();
    const clock = new FakeClock(1);
    const orchestrator = new Orchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: db,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: dir,
      sourceProjectOverview: async ({ externalId }) =>
        `Project overview: Project\n\nContext of ${externalId}`,
    });
    try {
      const { id, brief } = await startTestWork(
        db,
        testIssue("PAS-1", { title: "Child", description: "Issue {{conversation}}" }),
      );
      const epic = { ...issue, identifier: "PAS-2", title: "Parent", description: "Parent text" };
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ brief: { ...brief!, epic } })
          .where(eq(q.t.workItem.id, id)),
      );
      const options = {
        home: dir,
        csrfToken: "token",
        readRunValues: (identifier: string) => orchestrator.readRunValues(identifier),
      };
      const preview = async (template: string, identifier: string, token = "token") =>
        (await handleBriefSettingsRequest(
          new Request("http://localhost/api/settings/brief/preview", {
            method: "POST",
            headers: { "x-paws-csrf": token, "content-type": "application/json" },
            body: JSON.stringify({ template, identifier }),
          }),
          options,
        ))!;
      const invalid = await preview("{{bad}}", "PAS-1");
      expect(invalid.status).toBe(400);
      expect(await invalid.text()).toContain("bad");
      expect((await preview("{{issue.title}}", "PAS-1", "other")).status).toBe(403);

      const shown = await preview(
        "{{issue.description}}\n\n{{parent}}\n\n{{project_overview}}\n\n{{user_updates}}",
        "PAS-1",
      );
      expect(shown.status).toBe(200);
      const result = (await shown.json()) as {
        identifier: string;
        text: string;
        total: number;
        sections: { name: string; characters: number }[];
      };
      expect(result.identifier).toBe("PAS-1");
      expect(result.text).toContain("Issue {{conversation}}");
      expect(result.text).toContain("Delegation context: PAS-2: Parent");
      expect(result.text).toContain("Project overview: Project\n\nContext of issue-PAS-1");
      expect(result.text).not.toContain("[Sample]");
      expect(result.total).toBe(result.text.length);
      expect(
        result.sections.find((section) => section.name === "parent")?.characters,
      ).toBeGreaterThan(0);

      const missing = await preview("{{issue.title}}", "PAS-3");
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "No work item is named PAS-3." });

      const failing = await handleBriefSettingsRequest(
        new Request("http://localhost/api/settings/brief/preview", {
          method: "POST",
          headers: { "x-paws-csrf": "token", "content-type": "application/json" },
          body: JSON.stringify({ template: "{{issue.title}}", identifier: "PAS-1" }),
        }),
        { ...options, readRunValues: () => Promise.reject(new Error("no database")) },
      );
      expect(failing?.status).toBe(502);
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
        readRunValues: async () => null,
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
