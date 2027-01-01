import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { workflowTeamMachinesSteps } from "../src/db";
import { readWorkflowFiles } from "../src/workflows/reading";
import { describePglite, seed } from "./pglite-fixtures";
import { workflowPageFixture, type WorkflowPageFixture } from "./workflow-page-fixture";
import { FLOW, FOUND, PLAN } from "./workflow-people-world";

describePglite((open) => {
  const withPage = (name: string, body: (at: WorkflowPageFixture) => Promise<void>) =>
    test(name, async () => {
      const at = await workflowPageFixture(await open());
      try {
        await body(at);
      } finally {
        await at.close();
      }
    });
  const readFiles = (at: WorkflowPageFixture, files: Record<string, string>, commit = "a1") =>
    readWorkflowFiles(
      at.db,
      "w",
      at.kit,
      async () => ({
        ...{ ok: true, commit },
        files: Object.entries(files).map(([name, text]) => ({
          ...{ path: `.paws/workflows/${name}.yaml`, object: `${name}-${commit}`, text },
        })),
      }),
      at.clock.now(),
    );

  withPage("a person reads the runs, opens one and presses", async (at) => {
    const id = await at.begin("41");
    await at.end(id, "search", { gives: FOUND });
    await at.end(id, "plan", { gives: PLAN });
    expect(await at.ask("member", "GET", "/waiting")).toEqual({ status: 200, body: { count: 1 } });
    const { body } = await at.ask("member", "GET", "/runs?state=waiting&team=support");
    expect(body).toMatchObject({ runs: [{ id, waitsForMe: true }], next: null });
    const { body: page } = await at.ask("member", "GET", `/runs/${id}`);
    const press = { do: "press", seen: page.revision, step: "ask", choice: "dismiss" };
    expect(await at.ask("member", "POST", `/runs/${id}`, press)).toMatchObject({
      ...{ status: 200, body: { kind: "saved", page: { state: "done" } } },
    });
    expect(await at.ask("member", "POST", `/runs/${id}`, press)).toMatchObject({
      ...{ status: 200, body: { kind: "changed", page: { state: "done" } } },
    });
  });

  withPage("answers what it can't do with a status and a reason", async (at) => {
    const hidden = await at.begin("1", { team: "ops" });
    const none = "This run doesn't exist, or you don't have access to it.";
    for (const [method, body] of [["GET"], ["POST", { do: "stop", seen: 1 }]] as const)
      expect(await at.ask("member", method, `/runs/${hidden}`, body)).toEqual({
        ...{ status: 404, body: { error: none } },
      });
    for (const query of ["state=odd", "after=1"])
      expect((await at.ask("member", "GET", `/runs?${query}`)).status).toBe(400);
    for (const body of [{ do: "stop" }, { do: "merge", seen: 1 }, { do: "stop", seen: 1, by: "a" }])
      expect((await at.ask("admin", "POST", `/runs/${hidden}`, body)).status).toBe(400);
    for (const path of ["/nothing", "/runs/a/b", "/teams", "/settings/x"])
      expect((await at.ask("admin", "GET", path)).status).toBe(404);
  });

  withPage("lists the files with their triggers and what is wrong with them", async (at) => {
    await readFiles(at, {
      "support/a": FLOW,
      "ops/b": FLOW,
      "gone/c": FLOW,
      "support/d": "title: 1",
    });
    await readFiles(
      at,
      { "support/a": FLOW, "ops/b": "title: [", "gone/c": FLOW, "support/d": "x: 1" },
      "b2",
    );
    const { body } = await at.ask("admin", "GET");
    expect(body.source).toMatchObject({ repository: "acme/app", commit: "b2", problem: null });
    expect(body.teams).toEqual(["ops", "support"]);
    const of = (id: string) => body.files.find((file: { id: string }) => file.id === id);
    expect(of("support/a")).toMatchObject({
      ...{ title: "Triage tickets", team: "support", problem: null, runs: true },
      triggers: [{ title: "A ticket", settings: [] }],
    });
    expect(of("ops/b")).toMatchObject({ runs: false, title: "Triage tickets" });
    expect(of("ops/b").problem).not.toBeNull();
    expect(of("gone/c")).toMatchObject({
      ...{ runs: false, problem: "Paws has no team gone. An admin can add it." },
    });
    expect(of("support/d")).toMatchObject({ runs: false, title: null, triggers: [] });
    const { body: mine } = await at.ask("member", "GET");
    expect(mine.files.map(({ id }: { id: string }) => id)).toEqual(["support/a", "support/d"]);
    expect(mine.teams).toEqual(["support"]);
  });

  withPage("anybody who may start work has the files read again", async (at) => {
    expect((await at.ask("member", "POST", "/read")).status).toBe(200);
    expect(at.reads).toHaveLength(1);
    await seed(at.db, (q) => q.orm.update(q.t.workspaceMember).set({ role: "observer" }));
    expect((await at.ask("member", "POST", "/read")).status).toBe(403);
    expect(at.reads).toHaveLength(1);
  });

  withPage("only admins read and change the settings", async (at) => {
    const team = { people: ["member"], repositories: ["acme/app"], machines: "automatic" };
    for (const [method, path, body] of [
      ["GET", "/settings"],
      ["PUT", "/source", { repository: null }],
      ["PUT", "/teams/support", team],
      ["DELETE", "/teams/support"],
    ] as const)
      expect(await at.ask("member", method, path, body)).toEqual({
        ...{ status: 403, body: { error: "Workspace settings are for admins only." } },
      });
    expect((await at.ask("admin", "GET", "/settings")).body.teams).toHaveLength(2);
  });

  withPage(
    "an admin who saves a team takes over from one who left or is no admin any more",
    async (at) => {
      const team = { people: [], repositories: [], machines: "automatic" };
      const save = async () => {
        expect(await at.ask("admin", "PUT", "/teams/support", team)).toMatchObject({ status: 200 });
        return (await at.db.run((q) => workflowTeamMachinesSteps(q, "w", "support"))).machinesBy;
      };
      const other = async (now: { role: "admin" | "member"; revokedAt: number | null }) => {
        await seed(at.db, (q) =>
          q.orm.update(q.t.workflowTeam).set({ machines: "automatic", machinesBy: "member" }),
        );
        await seed(at.db, (q) =>
          q.orm
            .update(q.t.workspaceMember)
            .set(now)
            .where(eq(q.t.workspaceMember.userId, "member")),
        );
        return save();
      };
      expect(await other({ role: "admin", revokedAt: null })).toBe("member");
      expect(await other({ role: "member", revokedAt: null })).toBe("admin");
      expect(await other({ role: "admin", revokedAt: at.clock.now() })).toBe("admin");
    },
  );

  withPage("an admin saves a team, its machines and the repository", async (at) => {
    for (const repository of ["acme/app", "acme/config"])
      await seed(at.db, (q) =>
        q.orm.insert(q.t.workspaceRepository).values({
          ...{ workspaceId: "w", repository, teamId: "team" },
        }),
      );
    const team = { people: ["member"], repositories: ["acme/app"], machines: "off" };
    const put = async (body: object, name = "billing") =>
      at.ask("admin", "PUT", `/teams/${name}`, body);
    expect(await put(team)).toMatchObject({ status: 200 });
    const machinesOf = () => at.db.run((q) => workflowTeamMachinesSteps(q, "w", "billing"));
    expect(await machinesOf()).toMatchObject({ machines: "off", machinesBy: null });
    const { body } = await put({ ...team, machines: "automatic" });
    expect(body.teams.find(({ name }: { name: string }) => name === "billing")).toEqual({
      ...{ ...team, name: "billing", machines: "automatic", machinesBy: "Ada" },
    });
    expect(await put({ ...team, people: ["nobody"] })).toMatchObject({ status: 409 });
    expect(await put({ ...team, repositories: ["acme/other"] })).toMatchObject({
      ...{ status: 409, body: { error: "acme/other isn't connected to this workspace." } },
    });
    expect(await put(team, "Big%20Team")).toMatchObject({ status: 409 });
    expect(await put({ people: [] })).toMatchObject({ status: 400 });

    expect((await at.ask("admin", "PUT", "/source", { repository: "acme/other" })).status).toBe(
      409,
    );
    expect(at.reads).toHaveLength(0);
    const chosen = await at.ask("admin", "PUT", "/source", { repository: "acme/config" });
    expect(chosen.body.repository).toBe("acme/config");
    expect(at.reads).toHaveLength(1);
    expect(
      (await at.ask("admin", "PUT", "/source", { repository: null })).body.repository,
    ).toBeNull();
    expect((await at.ask("admin", "GET")).body.source).toBeNull();

    expect((await at.ask("admin", "DELETE", "/teams/billing")).status).toBe(200);
    const audit = await at.db.run((q) =>
      q.all(
        q.orm
          .select()
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.userId, "admin")),
      ),
    );
    expect(audit.map(({ action, subject }) => [action, subject])).toEqual([
      ["settings.workflow-machines", "support: ask"],
      ["settings.workflow-team", "billing"],
      ["settings.workflow-team", "billing"],
      ["settings.workflow-machines", "billing: automatic"],
      ["settings.workflow-source", "acme/config"],
      ["settings.workflow-source", "none"],
      ["settings.workflow-team-removed", "billing"],
    ]);
  });
});
