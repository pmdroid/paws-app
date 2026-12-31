import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evidenceModel } from "../../../src/core";
import { model } from "./router";
import { relayImplementation } from "./relay-agent";

for (const estimates of [[0.18], [], [0, 0.18]]) {
  test(
    "the scoped Claude relay keeps usage separate from client estimates " +
      JSON.stringify(estimates),
    async () => {
      const root = mkdtempSync(join(tmpdir(), "paws-trial-"));
      const home = mkdtempSync("/dev/shm/paws-trial-");
      try {
        const worktreePath = join(root, "repo");
        mkdirSync(worktreePath);
        const trace = join(root, "trace.json");
        const script = join(root, "agent.json");
        writeFileSync(
          script,
          JSON.stringify({
            model: "opus",
            models: ["opus"],
            sessionId: "trial",
            inspectRoute: true,
            modelError: "the trial must not select an alias over ACP",
            steps: [
              ...estimates.map((amount) => ({
                type: "update",
                update: {
                  sessionUpdate: "usage_update",
                  used: 12,
                  size: 1000,
                  cost: { amount, currency: "USD" },
                },
              })),
              { type: "end", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
            ],
          }),
        );
        const costs: unknown[] = [];
        const tokens: number[] = [];
        const result = await relayImplementation(
          home,
          "proof-account",
        )({
          role: "implementer",
          itemId: "item",
          runId: "run",
          prompt: "implement",
          worktreePath,
          pawsRoot: join(root, ".paws"),
          command: process.execPath,
          args: [join(import.meta.dir, "../../../src/acp/testing/fake-agent.ts"), trace, script],
          profile: { agent: "claude", model: "opus" },
          checkpoint: false,
          updatePlan: { update: async () => undefined },
          env: { HOME: home, PATH: "/usr/bin:/bin" },
          onEvent(event) {
            if (event.type !== "session_update" || event.update.sessionUpdate !== "usage_update")
              return;
            tokens.push(event.update.used);
            if (event.update.cost != null) costs.push(event.update.cost);
          },
        });
        expect(result.stopReason, result.errorMessage).toBe("end_turn");
        expect(result.identity).toEqual({ session: "trial", provider: "openrouter", model });
        expect(evidenceModel(result.identity, "opus")).toBe(model);
        expect(tokens).toEqual(estimates.map(() => 12));
        expect(costs).toEqual([]);
        const observed = JSON.parse(readFileSync(trace, "utf8"));
        expect(observed.modelSelection).toBeUndefined();
        expect(observed.route).toMatchObject({ claude: true, oauth: false, model });
        expect(
          await Array.fromAsync(
            new Bun.Glob("**/*").scan({ cwd: home, dot: true, onlyFiles: false }),
          ),
        ).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
}
