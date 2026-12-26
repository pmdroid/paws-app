import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { getItemCandidateSteps, getWorkItemSteps, type Db } from "../../src/db";
import { migratedHome } from "../helpers";
import { folderState, gitIn, ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import {
  addVmHost,
  filesHolding,
  machineEnv,
  openPaws,
  reachable,
  waitCalmly,
} from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const SECRET = "owners-secret-place";
const ENDED = ["completed", "failed", "manual", "awaiting_input", "cancelled"];

const POLICY = `specVersion: "0.1"
items:
  - id: counted
    kind: command
    gate: beforePR
    exec: ["test", "-f", "seen.txt"]
    timeoutSeconds: 60
`;

// Why: The agent writes down what its checkout holds, so the proof reads it from the commit.
const LOOK_AND_COMMIT = `
{ echo "files: $(ls -A | sort | tr '\\n' ' ')"
  echo "readme: $(cat README.md)"
  echo "remotes: $(git remote -v | tr '\\n' ' ')"
  echo "commits: $(git log --format=%s | tr '\\n' ' ')"
  env; cat .git/config; } > seen.txt
sed -i 's/seen.txt/never.txt/' .agents/closeout.yaml
git add -A && git commit -q -m 'Write down what is here'`;

export default {
  covers: [
    "src/local-repositories/**",
    "src/git-proxy/copy.ts",
    "src/runner-bundles/publish.ts",
    "src/db/local-repositories.ts",
    "test/proofs/fixtures/standalone-paws.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "A Paws without GitHub gives a runner the committed work of the owner's folder, keeps the agent's commit in its own copy, passes its final checks by the rules of the commit it started from, and never writes to the folder or says where it is",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const printed = keepPrinted();
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const folder = await ownersFolder(join(process.env.PAWS_VERIFY_ROOT!, SECRET, "widgets"), {
        ".agents/paws.yaml": "version: 1\n",
        ".agents/closeout.yaml": POLICY,
      });
      const before = folderState(folder.path);
      const unchanged = (when: string) =>
        proof.expect(
          `the folder is the same byte for byte after ${when}`,
          Bun.deepEquals(folderState(folder.path), before),
          { entries: before.length },
        );
      const home = await migratedHome(join(root, "paws"));
      const paws = await openPaws({
        ...machineEnv(root, home, network.path),
        // Why: The owner signs in one agent, which then also reviews.
        PAWS_DEFAULT_REVIEWER_AGENT: "claude",
        PAWS_DEFAULT_REVIEWER_MODEL: "claude-sonnet-5-6",
      });
      closers.push(paws.paws.stop);
      const { store } = paws.paws;
      const host = await addVmHost(paws, {
        root,
        signIn: "sk-ant-oat01-local",
        limit: 1,
        steps: (command) =>
          command.type === "run"
            ? [{ type: "terminal", command: "sh", args: ["-c", LOOK_AND_COMMIT] }]
            : [],
      });
      closers.unshift(host.stop);

      const added = await paws.send("/api/local-repositories", { path: folder.path });
      proof.expect(
        "adding the folder answers with its name and branch only",
        Bun.deepEquals(added, { id: added.id, name: "widgets", branch: "master" }),
        added,
      );
      unchanged("adding it");

      const work = (clientToken: string) => ({
        clientToken,
        title: "Count widgets",
        brief: "Count them.",
        acceptanceCriteria: "",
        repository: added.id,
        mode: "code",
      });
      const { itemId } = await paws.send("/api/work", work("first"));
      const read = () =>
        store.run(function* (q) {
          return {
            item: yield* getWorkItemSteps(q, itemId),
            candidate: yield* getItemCandidateSteps(q, itemId),
          };
        });
      await waitCalmly(
        proof,
        "the final checks end",
        async () => {
          const state = (await read()).item?.state ?? "";
          if (state === "queued") await paws.look();
          return ENDED.includes(state);
        },
        180_000,
      );
      const { item, candidate } = await read();
      proof.expect(
        "the run finished with a commit of its own, and its final checks passed",
        item?.state === "completed" &&
          candidate !== null &&
          candidate.sha !== folder.head &&
          item.acceptedHead === candidate.sha &&
          item.deliveredHead === null,
        {
          state: item?.state,
          accepted: item?.acceptedHead,
          delivered: item?.deliveredHead,
          candidate: candidate?.sha,
          ran: host.ran.map((one) => one.command.type),
        },
      );
      const copy = join(home, "local-repositories", `${added.id.slice("local:".length)}.git`);
      const seen = await gitIn(copy, "show", `${candidate!.branch}:seen.txt`);
      proof.expect(
        "the runner got the one commit of master, and nothing that was not committed",
        /^files: \.agents \.git README\.md seen\.txt src $/m.test(seen) &&
          /^readme: Committed$/m.test(seen) &&
          /^commits: First $/m.test(seen) &&
          (await gitIn(copy, "rev-parse", `${candidate!.branch}^`)) === folder.head,
        { seen: seen.split("\n").filter((line) => /^(files|readme|commits|remotes):/.test(line)) },
      );
      proof.expect(
        "the agent asked for a final check that fails, and the owner's rules still decided",
        (await gitIn(copy, "show", `${candidate!.branch}:.agents/closeout.yaml`)).includes(
          "never.txt",
        ),
        {},
      );
      unchanged("a run and its final checks");

      const places = {
        commands: host.ran.filter((one) => JSON.stringify(one).includes(SECRET)).length,
        checkout: seen.includes(SECRET),
        printed: printed.lines.filter((line) => line.includes(SECRET)),
        files: filesHolding(root, SECRET).filter((path) => !path.includes("/pglite/")),
        tables: await tablesHolding(store, SECRET),
      };
      proof.expect(
        "only the folder's own row in the database says where it is",
        Bun.deepEquals(places, {
          commands: 0,
          checkout: false,
          printed: [],
          files: [],
          tables: ["local_repository"],
        }),
        places,
      );

      await paws.send(`/api/local-repositories/${added.id}`, undefined, "DELETE");
      const refused = await paws.request("/api/work", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(work("second")),
      });
      const kept = await read();
      proof.expect(
        "removing the folder keeps its item and its commit, and refuses new work on it",
        refused.status >= 400 &&
          refused.status < 500 &&
          kept.item !== undefined &&
          kept.candidate?.sha === candidate?.sha &&
          (await gitIn(copy, "rev-parse", candidate!.branch)) === candidate?.sha,
        { status: refused.status, answer: await refused.text(), state: kept.item?.state },
      );
      unchanged("removing it");
      network.expectNoCodeHostOrTracker(proof);
      proof.expect("no part of the computer failed", host.failures.length === 0, host.failures);
    } finally {
      for (const close of closers) await close();
      printed.restore();
      network.restore();
    }
  },
} satisfies Proof;

/* Why: Paws and the runner print their logs here, so the lines are what a log file would hold. */
function keepPrinted() {
  const lines: string[] = [];
  const names = ["log", "info", "warn", "error"] as const;
  const native = names.map((name) => console[name]);
  names.forEach((name, at) => {
    console[name] = (...parts: unknown[]) => {
      lines.push(Bun.inspect(parts));
      native[at]!(...parts);
    };
  });
  return {
    lines,
    restore: () => names.forEach((name, at) => (console[name] = native[at]!)),
  };
}

async function tablesHolding(store: Db, text: string): Promise<string[]> {
  // Why: Postgres shows a column of bytes as hex.
  const bytes = Buffer.from(text).toString("hex");
  return await store.run(function* (q) {
    const tables = yield* q.all(
      q.orm
        .select({ name: sql<string>`table_name` })
        .from(sql`information_schema.tables`)
        .where(sql`table_schema = current_schema() AND table_type = 'BASE TABLE'`),
    );
    const holding: string[] = [];
    for (const { name } of tables) {
      const rows = yield* q.all(
        q.orm
          .select({ one: sql<number>`1` })
          .from(sql`${sql.identifier(name)} AS r`)
          .where(sql`strpos(r::text, ${text}) > 0 OR strpos(r::text, ${bytes}) > 0`)
          .limit(1),
      );
      if (rows.length) holding.push(name);
    }
    return holding;
  });
}
