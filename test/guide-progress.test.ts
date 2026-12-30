import { expect, test } from "bun:test";
import { startPaws } from "../src/index";
import { migratedHome } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
test("a new local owner can pause, resume and finish with zero projects", async () => {
  const paws = await startPaws(localEnv(await migratedHome()));
  try {
    const local = await openLocalPaws(paws.server);
    const read = async () =>
      (await (await local.request("/api/auth/session")).json()) as {
        onboarding: { revision: number; status: string; preset: string; resumeAt: string };
        setup: { repositories: number };
      };
    expect((await read()).onboarding).toEqual({
      status: "active",
      revision: 1,
      resumeAt: "workflow",
      preset: "local",
    });
    const save = (changes: Record<string, unknown>, csrf = local.session.csrfToken) =>
      local.request("/api/setup/onboarding", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": csrf },
        body: JSON.stringify({
          workspaceId: local.session.workspaceId,
          role: "admin",
          preset: "local",
          resumeAt: "agents",
          status: "paused",
          expectedRevision: 1,
          ...changes,
        }),
      });
    expect((await save({}, "wrong")).status).toBe(403);
    expect((await save({ workspaceId: "other" })).status).toBe(403);
    expect((await save({ secret: "forbidden" })).status).toBe(400);
    expect((await save({})).status).toBe(200);
    expect((await read()).onboarding).toMatchObject({
      status: "paused",
      resumeAt: "agents",
      revision: 2,
    });
    expect((await save({})).status).toBe(409);
    expect(
      (await save({ expectedRevision: 2, resumeAt: "review", status: "complete" })).status,
    ).toBe(200);
    const finished = await read();
    expect((await local.request("/dashboard/projects")).status).toBe(200);
    expect((await local.request("/dashboard/projects/obsolete")).status).toBe(404);
    expect(finished.setup.repositories).toBe(0);
    expect(finished.onboarding.status).toBe("complete");
  } finally {
    await paws.stop();
  }
}, 60000);
