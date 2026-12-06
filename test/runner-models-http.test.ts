import { expect, mock, test } from "bun:test";
import { startDashboardFixture } from "./dashboard-fixture";

test.each([false, true])(
  "serves bundled catalogs with runner control configured: %s",
  async (configured) => {
    const runnerControl = mock(async () =>
      Response.json({ error: "Runner control is starting." }, { status: 503 }),
    );
    const fixture = await startDashboardFixture({
      runnerControl: configured ? runnerControl : undefined,
    });
    try {
      const response = await fetch(`${fixture.origin}/api/runners/models`, {
        headers: { cookie: fixture.cookie },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({
        catalogs: [
          {
            agent: "claude",
            defaultModel: "fable",
            models: [{ id: "opus" }, { id: "fable" }, { id: "sonnet" }, { id: "haiku" }],
          },
          { agent: "codex", defaultModel: "gpt-6.1-sol" },
          { agent: "grok", defaultModel: "grok-4.7" },
        ],
      });
      expect(runnerControl).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  },
);
