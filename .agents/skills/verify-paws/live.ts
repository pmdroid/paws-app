import { followLocalChange } from "./lifecycle";
import { recoverBoat } from "./boat-recovery";
import { randomUUID } from "node:crypto";
import { boatFlow } from "./boat";
import type { IssueVmDrivers } from "../../../src/issue-vm";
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
  say,
} from "../../../test/proofs/fixtures/standalone-paws";
import { refuseNetwork } from "../../../test/proofs/fixtures/refused-network";
import { getWorkItem } from "../../../src/db";
import { waitFor } from "../../../test/wait-for";
import { openRouter, model } from "./router";
import { agents, installAgent, programs, reviewReadFix } from "./programs";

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

async function stopAll(close: Array<() => Promise<unknown>>) {
  const errors = [];
  for (const stop of close) {
    try {
      await stop();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Proof cleanup failed");
}

async function drive(
  root: string,
  evidence: string,
  relay?: { node: string; url: string; token: string },
  boatKey?: string,
  lifecycle?: string,
) {
  const image = process.env.PAWS_TEST_VM_IMAGE;
  const reviewerModel = relay ? model : "test-model";
  const { path, head } = await ownersFolder(
    join(root, "owner", "math"),
    image || boatKey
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
  if (relay) {
    installAgent(root, "claude");
    installAgent(root, "codex");
  }
  const nativeFetch = globalThis.fetch;
  const network = refuseNetwork(root, (address) =>
    address.href === "https://api.openai.com/v1/models"
      ? Response.json({ data: [] })
      : reachable(address),
  );
  try {
    const home = await homeWithClaude(root);
    await withHomeStore(home, (db) => installPackagedPlugin(db, "codex"));
    const drivers: IssueVmDrivers = {};
    if (boatKey) await withHomeStore(home, (db) => installPackagedPlugin(db, "boat"));
    const machine = machineEnv(root, home, network.path);
    const env = {
      ...machine,
      PAWS_DEFAULT_REVIEWER_AGENT: "codex",
      PAWS_DEFAULT_REVIEWER_MODEL: reviewerModel,
    };
    let app = await openPaws(env, boatKey ? { issueVmDrivers: drivers } : undefined);
    const { send, request, paws } = app;
    close.push(() => app.paws.stop());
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
    const guest = image
      ? await kvmMachine(root, image, relay ? [] : repair, review, relay)
      : undefined;
    const boat =
      boatKey && relay
        ? await boatFlow({ app, root, evidence, machine, drivers, relay, boatKey, nativeFetch })
        : undefined;
    const localHost = boat
      ? undefined
      : await addVmHost(app, {
          root,
          signIn: "sk-ant-oat01-local",
          limit: 1,
          machines: guest?.machines,
          steps: (command) =>
            lifecycle && command.type === "task"
              ? [say("Delivery confirmed.")]
              : !relay && command.type === "run"
                ? repair
                : [],
          ...(guest
            ? {}
            : relay
              ? { agents, programs: programs(root, relay.node, relay.url, relay.token) }
              : { programs: () => ({ providerCli: () => review }) }),
        });
    const host = boat ?? localHost!;
    if (boat) close.push(host.stop);
    else close.unshift(host.stop);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      args: ["--disable-background-networking"],
    });
    close.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const origin = () => "http://127.0.0.1:" + app.paws.server.port;
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin() ? route.continue() : route.abort(),
    );
    const post = (endpoint: string) =>
      page.waitForResponse(
        (r) => r.url() === origin() + endpoint && r.request().method() === "POST",
      );
    await page.goto(origin() + "/dashboard/issues");
    await page.locator("[data-folder-path]").fill(path);
    await page.locator("[data-folder-action=add]").click();
    const id = await page.locator("[data-local-folder]").getAttribute("data-local-folder");
    assert(id);
    await page.locator("#new-work-repository").selectOption(id);
    await page.locator("#new-work-title").fill("Fix integer addition");
    await page
      .locator("#new-work-brief")
      .fill(
        "Implementer: First Read add.py in the current working directory. Next use Edit on that same file to change the subtraction operator to addition. Only edit add.py. Then list_checks and run_check with id 'arithmetic' once. Finish with one sentence. Paws commits and requests review. Reviewer: inspect the Git diff and read add.py and check.py in one read-only command, then report findings.",
      );
    await page.locator("#new-work-acceptanceCriteria").fill("Both assertions pass.");
    await page.locator("#new-work-mode").selectOption("code");
    const start = post("/api/work");
    await page.getByRole("button", { name: "Start work", exact: true }).click();
    const { itemId, key } = z
      .object({ itemId: z.string(), key: z.string() })
      .parse(await (await start).json());
    console.log("Work", itemId);
    const follow =
      lifecycle && localHost ? await followLocalChange(app, localHost, itemId, key) : undefined;
    await page.goto(origin() + "/dashboard/issues/" + key);
    await page.getByText("Fix integer addition", { exact: true }).first().waitFor();
    await page.screenshot({ path: join(evidence, "submitted.png") });
    const wait = async (setup: boolean) =>
      waitFor(
        async () => {
          guest?.read();
          boat?.read();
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
          timeoutMs: setup ? (boat ? 420000 : 240000) : 480000,
          what: setup ? "runner preparation" : "review and delivery",
        },
      );
    await wait(true);
    const result = await wait(false);
    assert(result);
    if (boat && result.state !== "completed") {
      await page.reload();
      await page.getByText("Fix integer addition", { exact: true }).first().waitFor();
      await page.screenshot({ path: join(evidence, "stopped.png"), fullPage: true });
    }
    assert.equal(result.state, "completed");
    await follow?.removeGuest();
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
    const cloud = await boat?.finish(itemId, head);
    const commands = cloud?.commands ?? kvm?.commands ?? host.ran.map(({ command }) => command);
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
    const sawFix =
      !!cloud ||
      !!kvm ||
      (relay ? reviewReadFix(root) : await Bun.file(join(root, "read-fix")).exists());
    assert(sawFix, "Codex must read the corrected source");
    await page.goto(origin() + "/dashboard/issues/" + key);
    await page.locator("input[name=newBranch]").fill("addition");
    await page.screenshot({ path: join(evidence, "diff.png") });
    const interrupted = lifecycle === "--recover";
    let accepted;
    if (interrupted) {
      assert(follow);
      await page.goto("about:blank");
      await follow.interrupt(home, path, head, diff.headSha);
    } else {
      const accept = post("/api/work/local-change");
      await page.getByRole("button", { name: "Accept as a new branch" }).click();
      accepted = await (await accept).json();
      if (follow) {
        assert.equal(accepted.outcome, "accepted");
        assert.equal(accepted.head, diff.headSha);
        await page.goto("about:blank");
      }
    }
    const recovery = await follow?.finish(
      () => app,
      async () => {
        await app.paws.stop();
        app = await openPaws(env);
      },
      diff.headSha,
      interrupted,
    );
    if (follow) {
      const repeated = await app.send("/api/work/local-change", {
        itemId,
        baseSha: head,
        headSha: diff.headSha,
        newBranch: "addition",
      });
      assert.equal(repeated.head, diff.headSha);
      accepted = repeated;
      await page.goto(origin() + "/dashboard/issues/" + key);
    }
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
      recovery,
      kvm,
      boat: cloud,
      itemId,
      runId: run.runId,
      clients: relay ? "live" : "scripted",
      ...(relay ? { adapters: agents().installed() } : {}),
      head,
      accepted: diff.headSha,
      branch: accepted.branch,
      implementation: relay
        ? {
            agent: "claude",
            provider: "openrouter",
            model,
            placementModel: run.profile.model ?? null,
            servedModel: null,
          }
        : run.profile,
      review: {
        agent: "codex",
        model: reviewerModel,
        ...(relay ? { provider: "openrouter", servedModel: null } : {}),
        head: diff.headSha,
        sawFix,
      },
    };
  } finally {
    try {
      await stopAll(close);
    } finally {
      network.restore();
    }
  }
}

if (process.argv[2] === "--scripted" || process.argv[2] === "--live") {
  const live = process.argv[2] === "--live";
  const boat = process.argv[3] === "--boat";
  if (boat) assert(live && process.env.PAWS_BOAT_CONFIRM === "one-personal-issue-vm");
  const kvm = process.argv[3] === "--kvm";
  const lifecycle =
    !live && ["--lifecycle", "--recover"].includes(process.argv[3] ?? "")
      ? process.argv[3]
      : undefined;
  assert(process.argv.length === (kvm || boat || lifecycle ? 4 : 3));
  if (kvm) assert(process.env.PAWS_TEST_VM_IMAGE);
  const evidence =
    !live && process.env.PAWS_EVIDENCE_DIR
      ? join(process.env.PAWS_EVIDENCE_DIR, "browser")
      : mkdtempSync(join(tmpdir(), live ? "paws-live-" : "paws-browser-"));
  if (!live && process.env.PAWS_EVIDENCE_DIR) mkdirSync(evidence, { mode: 0o700 });
  const { root, env } = throwawayEnvironment();
  console.log("Evidence", evidence);
  let relay: Awaited<ReturnType<typeof openRouter>> | undefined;
  let code;
  try {
    const driverCommand = [process.execPath, "--no-env-file", import.meta.path];
    const label = randomUUID().replaceAll("-", "");
    let boatKey: string | undefined;
    if (live) {
      const executable = Bun.spawnSync(["node", "-p", "process.execPath"]);
      assert.equal(executable.exitCode, 0);
      driverCommand.push("--drive", realpathSync(executable.stdout.toString().trim()), evidence);
      assert(!process.stdin.isTTY, "Supply the trial key on standard input");
      const [key, boatToken] = (await Bun.stdin.text()).trim().split(/\s+/);
      if (boat) {
        assert(boatToken?.startsWith("boat_"));
        boatKey = boatToken;
      }
      if (!key?.startsWith("sk-or-v1-")) throw Error("Missing OpenRouter key");
      relay = await openRouter(key, kvm ? join(root, "openrouter.sock") : undefined);
    } else driverCommand.push("--drive-scripted", evidence, ...(lifecycle ? [lifecycle] : []));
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
          PAWS_VERIFY_BOAT_LABEL: boat ? label : undefined,
          PAWS_CLOUDFLARED: boat ? (Bun.which("cloudflared") ?? undefined) : undefined,
          PAWS_TEST_VM_IMAGE: kvm ? process.env.PAWS_TEST_VM_IMAGE : undefined,
          PLAYWRIGHT_BROWSERS_PATH:
            process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(process.env.HOME!, ".cache/ms-playwright"),
          PLAYWRIGHT_CHROMIUM_EXECUTABLE: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        },
        stdin: relay ? Buffer.from(JSON.stringify([relay.url, relay.token, boatKey])) : "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    const interrupt = () => {
      if (child.exitCode === null) child.kill(kvm ? "SIGKILL" : "SIGTERM");
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    try {
      code = await child.exited;
      if (boatKey && code !== 0) await recoverBoat(evidence, label, boatKey);
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (relay) {
      const usage = await relay.close();
      writeFileSync(join(evidence, "usage.json"), JSON.stringify(usage), { flag: "wx" });
      assert.equal(usage.spent, 0);
      if (code === 0) assert(usage.calls.messages > 0 && usage.calls.responses > 0);
    }
  }
  assert.equal(code, 0);
  console.log("PASS", await Bun.file(join(evidence, "accepted.json")).json());
} else if (process.argv[2] === "--drive" || process.argv[2] === "--drive-scripted") {
  const root = process.env.PAWS_VERIFY_ROOT!;
  assert(
    root && realpathSync(root) === root && process.env.PAWS_HOME === join(root, "home", ".paws"),
  );
  const evidence = process.argv[2] === "--drive" ? process.argv[4]! : process.argv[3]!;
  const [url, token, boatKey] =
    process.argv[2] === "--drive" ? JSON.parse(await Bun.stdin.text()) : [];
  const outcome = await drive(
    root,
    evidence,
    process.argv[2] === "--drive" ? { node: process.argv[3]!, url, token } : undefined,
    boatKey,
    process.argv[2] === "--drive-scripted" ? process.argv[4] : undefined,
  );
  writeFileSync(join(evidence, "accepted.json"), JSON.stringify(outcome), { flag: "wx" });
} else throw Error("Expected --live or --scripted");
