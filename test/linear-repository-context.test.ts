import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, runAgent } from "../src/acp";
import { systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  getWorkItemRepository,
  listOutbox,
  taskRequiresRepositorySteps,
} from "../src/db";
import { type AgentLaunch } from "../src/loop";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { askedQuestions, attachTestWork, postedTexts, testIssue } from "./start-work";

const scenarios = ["answer", "artifact", "open_repository"] as const;

test.each(
  scenarios.flatMap((scenario) => [
    { scenario, execution: "local" },
    { scenario, execution: "remote" },
  ]),
)(
  "result work ($scenario) reads only its own repository, on $execution execution across restart",
  async ({ scenario, execution }) => {
    const mode = scenario === "artifact" ? "artifact" : "answer";
    // Invariant: Result work with its repository left open needs none, so Paws asks for none.
    const bound = scenario !== "open_repository";
    const home = tempHome();
    const root = join(home, "paws");
    const source = join(home, "source");
    mkdirSync(root);
    await git(["init", "-b", "main", source]);
    writeFileSync(join(source, "app.txt"), "Application source");
    await git(["-C", source, "add", "."]);
    await git([
      "-C",
      source,
      "-c",
      "user.name=Paws Test",
      "-c",
      "user.email=paws@example.com",
      "commit",
      "-m",
      "Seed",
    ]);
    const initialHead = (await git(["-C", source, "rev-parse", "HEAD"])).trim();
    const { db, close } = await tempStore();
    const repository = { owner: "acme", repo: "app", remoteUrl: source };
    const purposes: string[] = [];
    const reads: string[] = [];
    const launchFixture: AgentLaunch = (input) => {
      purposes.push(input.purpose);
      expect(input.purpose).toBe(mode);
      if (bound) {
        expect(input.prompt).toContain("./repository");
        expect(input.prompt).toContain(initialHead);
        expect(readFileSync(join(input.worktree, "repository", "app.txt"), "utf8")).toBe(
          "Application source",
        );
      } else {
        expect(input.prompt).not.toContain("./repository");
        expect(existsSync(join(input.worktree, "repository"))).toBe(false);
      }
      expect(existsSync(join(input.worktree, "repository", ".git"))).toBe(false);
      const script = join(home, "script.json");
      writeFileSync(
        script,
        JSON.stringify({
          steps: [
            { type: "fs_read", path: "repository/app.txt" },
            {
              type: "fs_write",
              path: "repository/app.txt",
              content: "Private scratch source",
            },
            ...(mode === "artifact"
              ? [
                  {
                    type: "fs_write",
                    path: "result.txt",
                    content: "Repository-based deliverable",
                  },
                  {
                    type: "publish_artifact",
                    path: "result.txt",
                    displayName: "result.txt",
                    mimeType: "text/plain",
                  },
                ]
              : []),
            {
              type: "update",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Complete repository result." },
              },
            },
            { type: "end" },
          ],
        }),
      );
      return {
        command: process.execPath,
        args: [
          resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"),
          join(home, "trace.json"),
          script,
        ],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
      };
    };
    const attach = () => {
      const jobs = new JobLoop(db, systemClock);
      const outbox = new OutboxDispatcher(db, systemClock);
      const orchestrator = attachTestWork({
        store: db,
        jobs,
        outbox,
        home,
        pawsRoot: root,
        secretsDir: join(root, "secrets"),
        publicUrl: "https://paws.example",
        workFiles: { root: join(home, "work-files"), secrets: async () => false },
        repositories: bound ? [repository] : [{ ...repository, repo: "other" }, repository],
        repositoryAccess: async (selected, _signal, access) => {
          expect(selected.owner).toBe(repository.owner);
          expect(access).toBe("read");
          reads.push(selected.repo);
          return true;
        },
        issues: [
          testIssue("ENG-1", {
            title: "Explain or screenshot this repository",
            mode,
            ...(bound ? {} : { repository: null }),
          }),
        ],
        launch:
          execution === "local"
            ? launchFixture
            : () => {
                throw new Error("Selected remote execution must not launch a local agent");
              },
        remoteExecution:
          execution === "remote"
            ? {
                agentForItem(itemId) {
                  return async (options) => {
                    expect((await getWorkItem(db, itemId))?.currentRunId).not.toBeNull();
                    return runAgent({
                      ...options,
                      ...launchFixture({
                        purpose: mode,
                        role: options.role,
                        profile: options.profile,
                        itemId: options.itemId,
                        worktree: options.worktreePath,
                        prompt: options.prompt,
                      }),
                    });
                  };
                },
              }
            : undefined,
      });
      return { orchestrator, jobs, outbox };
    };
    let f = attach();
    try {
      const { id } = await f.orchestrator.startIssue();
      expect(purposes).toEqual([]);
      await f.orchestrator.shutdown();
      await f.outbox.idle();
      f = attach();
      await f.jobs.tick();
      expect((await getWorkItem(db, id))?.state).toBe("completed");
      expect(await getWorkItemRepository(db, id)).toEqual(bound ? repository : null);
      expect(await db.run((q) => taskRequiresRepositorySteps(q, id))).toBe(bound);
      expect(await askedQuestions(db)).toEqual([]);
      expect(purposes).toEqual([mode]);
      expect(reads).toEqual(bound ? ["app"] : []);
      expect(
        (await listOutbox(db))
          .filter((row) => row.target === "issue_source" && row.op === "status")
          .map((row) => (row.payload as { update: { status: string } }).update.status),
      ).toEqual(["started", "done"]);
      const responses = await postedTexts(db, "response");
      expect(responses).toHaveLength(1);
      expect(responses[0]!.body).toContain("Complete repository result.");
      if (mode === "artifact")
        expect(responses[0]!.body).toMatch(/- \[result\.txt\]\(<https:\/\/paws\.example\/[^>]+>\)/);
      expect(readFileSync(join(source, "app.txt"), "utf8")).toBe("Application source");
      expect((await git(["-C", source, "rev-parse", "HEAD"])).trim()).toBe(initialHead);
      expect((await git(["-C", source, "branch", "--format=%(refname:short)"])).trim()).toBe(
        "main",
      );
      expect(existsSync(join(root, "worktrees"))).toBe(false);
      const trace = JSON.parse(readFileSync(join(home, "trace.json"), "utf8"));
      expect(trace.fs[0]).toMatchObject(
        bound ? { op: "read", ok: true, content: "Application source" } : { op: "read", ok: false },
      );
      expect(trace.fs[1].ok).toBe(mode === "artifact");
    } finally {
      await f.orchestrator.shutdown();
      await f.outbox.idle();
      await close();
    }
  },
  20_000,
);
