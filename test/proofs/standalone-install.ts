import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getWorkItemSteps, sessionActivitySteps } from "../../src/db";
import { listWorkItemFiles, WORK_FILES_API_PATH } from "../../src/work-files";
import { migratedHome } from "../helpers";
import { refuseNetwork } from "./fixtures/refused-network";
import {
  addVmHost,
  filesHolding,
  machineEnv,
  openPaws,
  reachable,
  say,
  spaced,
  waitCalmly,
} from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const CSV = "shelf,widgets\r\nA,12\r\nÜbergröße,0\r\n";
const SIGN_IN = "sk-ant-oat01-standalone-install-sign-in";
const ANSWER = "Two shelves are empty.";
const PLAN = "First count the shelves, then write the totals down.";
const DELIVERED = "The shelf counts are in the file.";
const MODES = ["answer", "plan", "artifact"] as const;
const SETTLED = ["completed", "failed", "manual", "cancelled", "awaiting_input"];

const agentSteps = {
  answer: [say(ANSWER)],
  plan: [say(PLAN)],
  artifact: [
    { type: "fs_write" as const, path: "shelves.csv", content: CSV },
    { type: "publish_artifact" as const, path: "shelves.csv" },
    say(DELIVERED),
  ],
};

export default {
  covers: [
    "src/issue-vm/**",
    "src/runner-placement/**",
    "src/runner-daemon/**",
    "src/runner-coordinator/enrollment-listener.ts",
    "src/provisioning/release.ts",
    "src/work-start/**",
    "src/work-files/**",
    "test/proofs/fixtures/refused-network.ts",
    "test/proofs/fixtures/standalone-paws.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "On an empty database, with every address outside this computer refused, a local Paws opens with no account. Its owner signs in one agent, adds a VM host and asks for an answer, a plan and a CSV file. Each is done in its own VM, and the file downloads byte for byte, also after a restart. Nothing calls GitHub or Linear, the transcripts stay on this computer, and no stored file holds the agent's sign-in.",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const home = await migratedHome(join(root, "paws"));
      const env = machineEnv(root, home, network.path);

      const first = await openPaws(env);
      closers.push(first.paws.stop);
      const { send, session } = first;
      proof.expect(
        "the dashboard opens for its owner with no account to sign in to",
        session.mode === "local" && session.signIn === null && session.role === "admin",
        { mode: session.mode, signIn: session.signIn, role: session.role },
      );

      const host = await addVmHost(first, {
        root,
        signIn: SIGN_IN,
        limit: MODES.length,
        steps: (command) => (command.type === "task" ? agentSteps[command.purpose] : []),
      });
      closers.unshift(host.stop);

      const work = {} as Record<(typeof MODES)[number], string>;
      for (const mode of MODES)
        work[mode] = (
          await send("/api/work", {
            clientToken: mode,
            title: `Shelf counts as ${mode}`,
            brief: "Use the shelf counts.",
            acceptanceCriteria: "",
            repository: null,
            mode,
          })
        ).itemId;
      const read = (itemId: string) => first.paws.store.run((q) => getWorkItemSteps(q, itemId));
      const states = async () =>
        Object.fromEntries(
          await Promise.all(MODES.map(async (mode) => [mode, (await read(work[mode]))?.state])),
        );
      const look = spaced(first.look);
      await waitCalmly(
        proof,
        "the three pieces of work settle",
        async () => {
          await look();
          return Object.values(await states()).every((state) => SETTLED.includes(String(state)));
        },
        120_000,
      );
      const ended = await states();
      proof.expect(
        "the question, the plan and the file are done",
        MODES.every((mode) => ended[mode] === "completed"),
        { ended, failures: host.failures },
      );
      const tasks = host.ran.flatMap(({ vm, command }) =>
        command.type === "task" ? [{ vm, runId: command.runId, itemId: command.itemId }] : [],
      );
      proof.expect(
        "each piece of work ran once, in a VM of its own",
        tasks.length === MODES.length && new Set(tasks.map(({ vm }) => vm)).size === MODES.length,
        tasks,
      );
      const posts = async (mode: (typeof MODES)[number]) =>
        first.paws.store.run((q) =>
          sessionActivitySteps(q, { itemId: work[mode], sessionIds: [] }),
        );
      const response = async (mode: (typeof MODES)[number]) =>
        (await posts(mode)).find(({ kind }) => kind === "response")?.body ?? "";
      const said = (await Promise.all(MODES.map(response))).join("\n\n");
      proof.expect(
        "the session shows the answer, the plan and the file's message",
        [ANSWER, PLAN, DELIVERED].every((text) => said.includes(text)),
        said,
      );

      const files = await listWorkItemFiles(first.paws.store, work.artifact, "output");
      const download = async (paws: typeof first) => {
        const answer = await paws.request(`${WORK_FILES_API_PATH}/${files[0]?.id}`);
        return { status: answer.status, body: await answer.text() };
      };
      const before = await download(first);
      proof.expect(
        "the CSV file downloads byte for byte",
        files.length === 1 && before.status === 200 && before.body === CSV,
        { files: files.length, ...before },
      );

      const stored = readdirSync(join(home, "runner-transcripts"));
      const shown = await Promise.all(
        tasks.map(async ({ runId }) =>
          (await first.request(`/api/runs/transcript?run=${runId}`)).text(),
        ),
      );
      proof.expect(
        "the transcripts are stored on this computer and open from there",
        // Why: A long turn uploads its transcript in more than one chunk, each a file of its own.
        stored.length >= MODES.length &&
          [ANSWER, PLAN, DELIVERED].every((text) => shown.some((log) => log.includes(text))),
        { stored, shown },
      );

      for (const close of closers.splice(0)) await close();
      const second = await openPaws(env);
      closers.push(second.paws.stop);
      const after = await download(second);
      proof.expect(
        "the same file opens after a restart",
        after.status === 200 && after.body === CSV,
        after,
      );
      const leaked = filesHolding(root, SIGN_IN);
      proof.expect("no stored file holds the agent's sign-in", leaked.length === 0, leaked);
      network.expectNoCodeHostOrTracker(proof);
    } finally {
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
