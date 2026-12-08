import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, mirrorPath, runAgent } from "../../src/acp";
import {
  type CloseoutSessionEvent,
  createCloseoutSession,
  RULECHECK_REUSED,
  workspacePolicyFiles,
} from "../../src/closeout-spec";
import {
  getItemCandidate,
  getWorkItemRepository,
  listWorkItems,
  recordItemCandidate,
} from "../../src/db";
import { runnerCheckout } from "../helpers";
import change from "./closeout-fix-round";
import { ACME, ACME_B, type Proof } from "./harness";

const scratch = (root: string) => mirrorPath(root, "acme", "widgets");
const checks: { item: string; reused: boolean; restored: boolean }[] = [];

export default {
  covers: ["src/loop/orchestrator.ts", "src/closeout-spec/facade.ts"],
  summary:
    "Closeout schedules Rulecheck and reuses an agent pass with stored candidates and mirrors disabled.",
  restoreCandidateCommits: true,
  secondIssue: true,
  ciPending: true,
  files: {
    ".agents/paws.yaml": "version: 1\nrulecheck: { mode: enforce }\n",
    ".rulecheck/rules/test.rule.ts": "export {};\n",
  },
  agent: (input) =>
    change
      .agent({
        ...input,
        worktree: runnerCheckout(process.env.PAWS_HOME!, input.itemId),
      })
      .map((step) => (step.type === "fs_write" ? { ...step, content: input.itemId + "\n" } : step)),
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: () => async (options) => {
      const item = (await listWorkItems(db)).find(({ linearIdentifier }) =>
        options.itemId.startsWith(linearIdentifier),
      )!;
      const { remoteUrl } = (await getWorkItemRepository(db, item.id))!;
      const { sha } = (await getItemCandidate(db, item.id))!;
      const repo = options.checksCommand
        ? options.worktreePath
        : runnerCheckout(options.pawsRoot, options.itemId);
      const at = (...args: string[]) => git(["-C", repo, ...args]);
      if (!existsSync(join(repo, ".git"))) await git(["clone", "--quiet", remoteUrl, repo]);
      await at("checkout", "--quiet", "--detach", sha);
      const bin = join(options.pawsRoot, "proof-bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "rulecheck"),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "rulecheck 0.2.1"; else echo \'{"findings":[]}\'; fi\n',
        { mode: 0o755 },
      );
      const events: CloseoutSessionEvent[] = [];
      const session = createCloseoutSession(repo, {
        policy: async () => ({ ...workspacePolicyFiles(repo), rulecheckMode: "enforce" }),
        basePath: [bin, dirname(Bun.which("git")!), "/bin"].join(":"),
        builtinRulecheck: Boolean(options.checksCommand),
        probeChecks: !options.checksCommand,
        carried: options.carried,
        onProgress: (progress) => events.push(progress),
      });
      const path = scratch(options.pawsRoot);
      if (options.checksCommand) {
        const shallow = await git(["--git-dir", path, "rev-parse", "--is-shallow-repository"]);
        await git(["--git-dir", path, "cat-file", "-e", `${options.mainSha}^{commit}`]);
        await git(["--git-dir", path, "cat-file", "-e", `${sha}^{commit}`]);
        checks.push({
          item: options.itemId,
          reused: options.carried?.includes(RULECHECK_REUSED) ?? false,
          restored: shallow.trim() === "true",
        });
        return {
          role: options.role,
          stopReason: "end_turn",
          authRequired: false,
          agentExited: true,
          cancelled: false,
          timedOut: false,
          closeoutReport: await session.runRemaining(options.checksCommand.rulecheckMode),
        };
      }
      const result = await runAgent({ ...options, worktreePath: repo });
      if (options.prepareOnly || options.role !== "implementer") return result;
      const head = (await at("rev-parse", "HEAD")).trim();
      await at("push", "origin", `HEAD:refs/heads/${item.branchName}`);
      await recordItemCandidate(db, {
        itemId: item.id,
        sha: head,
        branch: item.branchName,
        recordedAt: Date.now(),
      });
      if (item.linearIdentifier === ACME_B.identifier) {
        const answer = await session.run("rulecheck");
        if (!answer.startsWith("rulecheck passed.")) throw new Error(answer);
        for (const event of events) await options.closeoutProgress?.record(event);
      }
      return result;
    },
  }),
  async run(proof) {
    const path = scratch(process.env.PAWS_HOME!);
    for (const issue of [ACME, ACME_B]) {
      const hadScratch = existsSync(path);
      await proof.delegate(issue);
      const pass = issue === ACME_B;
      await proof.waitFor(
        "Closeout opens the pull request",
        () => proof.github.opened.length >= (pass ? 2 : 1),
      );
      const check = checks.find(({ item }) => item.startsWith(issue.identifier));
      const pr = proof.github.opened[pass ? 1 : 0];
      proof.expect(
        pass
          ? "Closeout reuses the trusted Rulecheck pass for the stored head"
          : "Closeout schedules Rulecheck for the stored head",
        !hadScratch &&
          check?.restored === true &&
          check.reused === pass &&
          pr?.body.includes("| rulecheck |") === true,
        { hadScratch, check, body: pr?.body, state: await proof.itemState(issue) },
      );
      if (!pass && existsSync(path)) renameSync(path, path + ".first");
    }
  },
} satisfies Proof;
