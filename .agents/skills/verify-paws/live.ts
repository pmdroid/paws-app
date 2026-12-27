import { kvmMachine } from "./kvm";
import type { FakeStep } from "../../../src/acp/testing/script";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { chromium } from "@playwright/test";
import { z } from "zod";
import { throwawayEnvironment } from "../../../scripts/throwaway-environment";
import { withHomeStore } from "../../../test/helpers";
import { installPackagedPlugin } from "../../../test/packaged-plugin";
import { ownersFolder, gitIn } from "../../../test/local-folder";
import {
  homeWithClaude,
  openPaws,
  addVmHost,
  machineEnv,
  reachable,
} from "../../../test/proofs/fixtures/standalone-paws";
import { refuseNetwork } from "../../../test/proofs/fixtures/refused-network";
import { getWorkItem } from "../../../src/db";
import { waitFor } from "../../../test/wait-for";
import { openRouter, model } from "./router";
import { agents, programs } from "./programs";

const fixture = {
  "add.py": "def add(a,b):\n    return a - b\n",
  "check.py": "from add import add\nassert add(2,3)==5\nassert add(5,-1)==4\n",
  ".agents/paws.yaml": "version: 1\n",
  ".agents/skills/review/SKILL.md":
    "---\nname: review\ndescription: Review addition\n---\nCheck the sum is correct and check.py is unchanged.",
  ".agents/closeout.yaml": `specVersion: "0.1"
items:
  - id: arithmetic
    kind: command
    gate: beforePR
    exec: ["python3", "-B", "check.py"]
    timeoutSeconds: 15
  - id: independent-review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    failOn: P1
    independence: {differentSession: true, differentModel: false}
`,
};

async function drive(
  root: string,
  evidence: string,
  relay?: { node: string; url: string; token: string },
) {
  const image = relay ? undefined : process.env.PAWS_TEST_VM_IMAGE;
  const reviewerModel = relay ? model : "test-model";
  const { path, head } = await ownersFolder(
    join(root, "owner", "math"),
    image
      ? {
          ...fixture,
          ".agents/paws.yaml": "version: 1\nvm:\n  resources: {cpus: 2, memory_gb: 4}\n",
        }
      : fixture,
  );
  const state = async () => [
    await gitIn(path, "rev-parse", "HEAD"),
    await gitIn(path, "status", "--porcelain=v2", "--branch"),
    await gitIn(path, "diff"),
    await gitIn(path, "diff", "--cached"),
    await Bun.file(join(path, "notes.txt")).text(),
  ];
  const before = await state();
  const check = (cwd: string) => Bun.spawnSync(["python3", "-B", "check.py"], { cwd }).exitCode;
  assert.equal(check(path), 1);
  const close: Array<() => Promise<unknown>> = [];
  const agentPrograms = relay ? programs(root, relay.node, relay.url, relay.token) : undefined;
  const network = refuseNetwork(root, (address) =>
    address.href === "https://api.openai.com/v1/models"
      ? Response.json({ data: [] })
      : reachable(address),
  );
  try {
    const home = await homeWithClaude(root);
    await withHomeStore(home, (db) => installPackagedPlugin(db, "codex"));
    const app = await openPaws({
      ...machineEnv(root, home, network.path),
      PAWS_DEFAULT_REVIEWER_AGENT: "codex",
      PAWS_DEFAULT_REVIEWER_MODEL: reviewerModel,
    });
    const { send, request, paws } = app;
    close.push(paws.stop);
    assert.equal(app.session.mode, "local");
    const accounts = "/api/runners/agent-accounts";
    const a = await send(accounts, { agent: "codex", label: "Codex" });
    await send(accounts + "/" + a.id + "/api-key", { key: "synthetic-codex-key-only" }, "PUT");
    const review = join(root, "review-fixture");
    if (!relay)
      writeFileSync(
        review,
        [
          "#!/bin/sh",
          "set -eu",
          'test "$1 $2" = "exec review"',
          'grep -Fq "return a + b" add.py',
          image
            ? `echo 'PAWS_F57 {"readFix":true}' > /dev/ttyS1`
            : 'touch "$(dirname "$0")/read-fix"',
          ...[
            { type: "thread.started", thread_id: "scripted-review" },
            { type: "item.completed", item: { type: "agent_message", text: "[]" } },
            { type: "turn.completed" },
          ].map((event) => "echo '" + JSON.stringify(event) + "'"),
        ].join("\n") + "\n",
        { mode: 0o700 },
      );
    const repair: FakeStep[] = [
      {
        type: "terminal",
        command: "sh",
        args: [
          "-c",
          "sed -i 's/return a - b/return a + b/' add.py && git add add.py && git commit -qm 'Fix integer addition'",
        ],
      },
    ];
    const guest = image ? await kvmMachine(root, image, repair, review) : undefined;
    const host = await addVmHost(app, {
      root,
      signIn: "sk-ant-oat01-local",
      limit: 1,
      machines: guest?.machines,
      steps: (command) => (!relay && command.type === "run" ? repair : []),
      ...(agentPrograms
        ? { agents, programs: agentPrograms }
        : { programs: () => ({ providerCli: () => review }) }),
    });
    close.unshift(host.stop);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      args: ["--disable-background-networking"],
    });
    close.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const origin = "http://127.0.0.1:" + paws.server.port;
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const post = (endpoint: string) =>
      page.waitForResponse((r) => r.url() === origin + endpoint && r.request().method() === "POST");
    await page.goto(origin + "/dashboard/issues");
    await page.locator("[data-folder-path]").fill(path);
    await page.locator("[data-folder-action=add]").click();
    const id = await page.locator("[data-local-folder]").getAttribute("data-local-folder");
    assert(id);
    await page.locator("#new-work-repository").selectOption(id);
    await page.locator("#new-work-title").fill("Fix integer addition");
    await page
      .locator("#new-work-brief")
      .fill(
        "Use the literal relative file_path ./add.py for both Read and Edit. Fix the addition operator. Only change add.py. Use the Paws list_checks and run_check tools to verify arithmetic. Finish with a one-line summary. Paws saves the edit as a Git commit and runs independent review. No shell commands are needed.",
      );
    await page.locator("#new-work-acceptanceCriteria").fill("Both assertions pass.");
    await page.locator("#new-work-mode").selectOption("code");
    const start = post("/api/work");
    await page.getByRole("button", { name: "Start work", exact: true }).click();
    const { itemId, key } = z
      .object({ itemId: z.string(), key: z.string() })
      .parse(await (await start).json());
    console.log("Work", itemId);
    const wait = async (setup: boolean) =>
      waitFor(
        async () => {
          guest?.read();
          const item = await getWorkItem(paws.store, itemId);
          assert(item);
          if (host.failures.length) {
            const frames = host.failures[0]!.match(/src\/[\w/.-]+\.ts:\d+:\d+/g);
            throw Error("Runner failure at " + frames?.slice(0, 4).join(", "));
          }
          if (
            setup
              ? item.state !== "queued"
              : [
                  "manual",
                  "failed",
                  "completed",
                  "awaiting_input",
                  "cancelled",
                  "recovering",
                ].includes(item.state)
          )
            return item;
          if (item.state === "queued") {
            await app.look("runner.models.refresh");
            await app.look();
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        },
        {
          timeoutMs: setup ? 240000 : 480000,
          what: setup ? "runner preparation" : "review and delivery",
        },
      );
    await wait(true);
    const result = await wait(false);
    assert(result);
    assert.equal(result.state, "completed");
    const response = await request("/api/work/local-change?item=" + itemId);
    assert.equal(response.status, 200);
    const diff = z
      .object({
        baseSha: z.string(),
        headSha: z.string(),
        files: z.array(z.object({ path: z.string() })),
      })
      .parse(await response.json());
    assert.equal(diff.baseSha, head);
    assert.equal(diff.headSha, result.acceptedHead);
    assert.deepEqual(
      diff.files.map((f) => f.path),
      ["add.py"],
    );
    const kvm = await guest?.finish(paws.store, itemId, head);
    const commands = kvm?.commands ?? host.ran.map(({ command }) => command);
    const run = commands.find((c) => c.type === "run");
    assert(run?.type === "run" && run.profile?.agent === "claude");
    assert(commands.some((c) => c.type === "checks" && c.repository.baseSha === diff.headSha));
    assert(
      commands.some(
        (c) =>
          c.type === "review" &&
          c.profile?.agent === "codex" &&
          c.profile.model === reviewerModel &&
          c.repository.baseSha === diff.headSha,
      ),
    );
    const sessions = join(root, "review", "sessions");
    let sawFix = !!kvm || (!relay && (await Bun.file(join(root, "read-fix")).exists()));
    if (relay)
      for (const file of new Bun.Glob("**/rollout*.jsonl").scanSync({ cwd: sessions })) {
        const lines = await Bun.file(join(sessions, file)).text();
        for (const line of lines.trim().split("\n")) {
          const event = JSON.parse(line);
          if (
            event.payload?.type === "function_call_output" &&
            event.payload.output?.includes("return a + b")
          )
            sawFix = true;
        }
      }
    assert(sawFix, "Codex must read the corrected source");
    await page.goto(origin + "/dashboard/issues/" + key);
    await page.locator("input[name=newBranch]").fill("addition");
    await page.screenshot({ path: join(evidence, "diff.png") });
    const accept = post("/api/work/local-change");
    await page.getByRole("button", { name: "Accept as a new branch" }).click();
    const accepted = await (await accept).json();
    const notice = page.locator("[data-local-change-accepted]");
    await notice.scrollIntoViewIfNeeded();
    assert((await notice.innerText()).includes("addition"));
    await page.reload();
    await notice.scrollIntoViewIfNeeded();
    assert((await notice.innerText()).includes("addition"));
    await page.screenshot({ path: join(evidence, "accepted.png") });
    assert.equal(accepted.outcome, "accepted");
    assert.equal(await gitIn(path, "rev-parse", "addition"), diff.headSha);
    assert.deepEqual(await state(), before);
    const checkout = join(root, "accepted");
    await gitIn(root, "clone", "--quiet", "--branch", "addition", path, checkout);
    assert.equal(check(checkout), 0);
    if (!relay)
      await gitIn(checkout, "bundle", "create", join(evidence, "addition.bundle"), "addition");
    network.expectNoCodeHostOrTracker({
      expect(name, passed) {
        assert(passed, name);
      },
    });
    return {
      kvm,
      itemId,
      runId: run.runId,
      clients: relay ? "live" : "scripted",
      ...(relay ? { adapters: agents().installed() } : {}),
      head,
      accepted: diff.headSha,
      branch: accepted.branch,
      implementation: run.profile,
      review: { agent: "codex", model: reviewerModel, head: diff.headSha, sawFix },
    };
  } finally {
    try {
      for (const stop of close) await stop();
    } finally {
      network.restore();
    }
  }
}

if (process.argv[2] === "--scripted") {
  const kvm = process.argv[3] === "--kvm";
  if (kvm) assert(process.env.PAWS_TEST_VM_IMAGE);
  const evidence = process.env.PAWS_EVIDENCE_DIR
    ? join(process.env.PAWS_EVIDENCE_DIR, "browser")
    : mkdtempSync(join(tmpdir(), "paws-browser-"));
  if (process.env.PAWS_EVIDENCE_DIR) mkdirSync(evidence, { mode: 0o700 });
  const { root, env } = throwawayEnvironment();
  console.log("Evidence", evidence);
  try {
    const driverCommand = [
      process.execPath,
      "--no-env-file",
      import.meta.path,
      "--drive-scripted",
      evidence,
    ];
    const child = Bun.spawn(
      kvm
        ? [
            "unshare",
            "--user",
            "--map-current-user",
            "--keep-caps",
            "--net",
            "--pid",
            "--fork",
            "--kill-child",
            "--mount-proc",
            "/bin/sh",
            "-ec",
            '/usr/sbin/ip link set lo up && exec "$@"',
            "paws-kvm",
            ...driverCommand,
          ]
        : driverCommand,
      {
        env: {
          ...env,
          PAWS_TEST_VM_IMAGE: kvm ? process.env.PAWS_TEST_VM_IMAGE : undefined,
          PLAYWRIGHT_BROWSERS_PATH:
            process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(process.env.HOME!, ".cache/ms-playwright"),
          PLAYWRIGHT_CHROMIUM_EXECUTABLE: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        },
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    const interrupt = () => child.kill(kvm ? "SIGKILL" : "SIGTERM");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    try {
      assert.equal(await child.exited, 0);
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
    console.log("PASS", await Bun.file(join(evidence, "accepted.json")).json());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else if (process.argv[2] === "--live") {
  const executable = Bun.spawnSync(["node", "-p", "process.execPath"]);
  assert.equal(executable.exitCode, 0);
  const node = executable.stdout.toString().trim();
  const evidence = mkdtempSync(join(tmpdir(), "paws-live-"));
  console.log("Evidence", evidence);
  assert(!process.stdin.isTTY, "Supply the trial key on standard input");
  const key = (await Bun.stdin.text()).trim();
  if (!key.startsWith("sk-or-v1-")) throw Error("Missing OpenRouter key");
  const { env, root } = throwawayEnvironment();
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE)
    env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  else
    env.PLAYWRIGHT_BROWSERS_PATH =
      process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(process.env.HOME!, ".cache/ms-playwright");
  try {
    const relay = await openRouter(key);
    let code;
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          import.meta.path,
          "--drive",
          realpathSync(node),
          evidence,
        ],
        {
          env,
          stdin: Buffer.from(JSON.stringify([relay.url, relay.token])),
          stdout: "inherit",
          stderr: "inherit",
        },
      );
      code = await child.exited;
    } finally {
      const usage = await relay.close();
      writeFileSync(join(evidence, "usage.json"), JSON.stringify(usage), { flag: "wx" });
      assert.equal(usage.spent, 0);
      if (code === 0) assert(usage.calls.messages > 0 && usage.calls.responses > 0);
    }
    assert.equal(code, 0);
    console.log("PASS", await Bun.file(join(evidence, "accepted.json")).json());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else if (process.argv[2] === "--drive" || process.argv[2] === "--drive-scripted") {
  const root = process.env.PAWS_VERIFY_ROOT!;
  assert(
    root && realpathSync(root) === root && process.env.PAWS_HOME === join(root, "home", ".paws"),
  );
  const evidence = process.argv[2] === "--drive" ? process.argv[4]! : process.argv[3]!;
  const [url, token] = process.argv[2] === "--drive" ? JSON.parse(await Bun.stdin.text()) : [];
  const outcome = await drive(
    root,
    evidence,
    process.argv[2] === "--drive" ? { node: process.argv[3]!, url, token } : undefined,
  );
  writeFileSync(join(evidence, "accepted.json"), JSON.stringify(outcome), { flag: "wx" });
} else throw Error("Expected --live or --scripted");
