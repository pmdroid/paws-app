import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeNpmRegistry } from "../../src/agent-catalog";
import { pluginPackagesSteps, putWorkspaceUser, type Db } from "../../src/db";
import {
  createPluginPackages,
  missingStage,
  startInstalledPlugins,
} from "../../src/plugin-packages";
import { archive } from "../packaged-plugin";
import { seed } from "../pglite-fixtures";
import fixRound from "./closeout-fix-round";
import type { Proof, ProofContext } from "./harness";

const NAME = "@acme/paws-shelf-check";
const VERSION = "1.0.0";
const ON = "[experimental]\nplugin_system = true\n";
const runs: unknown[] = [];
Object.assign(globalThis, { shelfCheckRuns: runs });
const CODE = `export default () => ({
  phase: "verify",
  async run({ round, config }) {
    globalThis.shelfCheckRuns.push({ round, config });
    return { kind: "pass", evidence: [] };
  },
  definition: {
    kind: "stage", name: "shelf-check", apiVersion: 1, implementationVersion: "${VERSION}",
    needs: [], configSchema: { type: "object", properties: { count: { type: "number" } } },
  },
});`;

let store: Db;
let installed: Awaited<ReturnType<typeof startInstalledPlugins>>;

async function load() {
  const folder = await mkdtemp(join(tmpdir(), "paws-check-plugin-"));
  try {
    installed = await startInstalledPlugins({ store, folder, off: false, integrations: {} });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function install() {
  const npm = createFakeNpmRegistry();
  const manifest = {
    format: 1,
    package: NAME,
    version: VERSION,
    id: "shelf-check",
    kind: "stage",
    label: "Shelf check",
    apiVersion: 1,
    needs: [],
    entry: "plugin.js",
    sha256: createHash("sha256").update(CODE).digest("hex"),
  };
  const bytes = archive([
    { path: "package/package.json", body: "{}" },
    { path: "package/paws-plugin.json", body: JSON.stringify(manifest) },
    { path: "package/plugin.js", body: CODE },
  ]);
  npm.publish(NAME, VERSION, {
    publishedAt: Date.now(),
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  });
  const packages = createPluginPackages({
    store,
    registry: npm.registry,
    baseUrl: "https://registry.test",
    now: Date.now,
    fetch: async () => new Response(new Uint8Array(bytes)),
  });
  const workspace = await store.run((q) =>
    q.one(q.orm.select({ id: q.t.workspace.id }).from(q.t.workspace)),
  );
  const admin = { workspaceId: workspace!.id, userId: "admin" };
  await putWorkspaceUser(store, {
    id: "admin",
    linearUserId: "admin",
    name: "Admin",
    email: "admin@example.test",
  });
  await seed(store, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      ...admin,
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: Date.now(),
    }),
  );
  await packages.install(admin, { package: NAME, version: VERSION });
}

async function heldFor(proof: ProofContext, reason: string) {
  const text = `shelves needs the shelf-check plugin, ${reason}`;
  const seen = proof.linear.questions.length;
  const held = await proof.waitFor(`the work waits because ${reason}`, async () => {
    await proof.flushLinear();
    return (
      (await proof.itemState()) === "awaiting_input" &&
      proof.linear.questions.some(({ body }) => body.includes(text))
    );
  });
  proof.expect(`The work waits and names the plugin, ${reason}`, held && runs.length === 0, {
    seen,
    questions: proof.linear.questions,
    runs,
  });
  return held;
}

export default {
  covers: [
    "src/plugin-packages/startup.ts",
    "src/plugin-packages/install.ts",
    "src/loop/verify-stages.ts",
    "src/closeout-spec/verify.ts",
  ],
  summary:
    "Work whose check is missing or turned off waits and says why. After the plugin is installed and Paws restarts, the check runs and the work merges.",
  config: ON,
  policy: `specVersion: "0.1"
items:
  - id: shelves
    kind: shelf-check
    config: { count: 2 }
    gate: beforePR
`,
  get verifyStages() {
    return installed?.stages;
  },
  missingStage: async (id) => missingStage(installed, await store.run(pluginPackagesSteps), id),
  agent: fixRound.agent,
  async run(proof) {
    runs.length = 0;
    store = proof.store;
    await load();
    await proof.delegate();
    if (!(await heldFor(proof, "which isn't installed"))) return;
    await install();
    await proof.answerInLinear("Retry Closeout");
    if (!(await heldFor(proof, "which is installed but runs only after Paws restarts"))) return;
    await load();
    await proof.restart();
    proof.setConfig("");
    await proof.answerInLinear("Retry Closeout");
    if (!(await heldFor(proof, "which is turned off"))) return;
    proof.expect("No pull request opens while the check waits", proof.github.opened.length === 0);
    proof.setConfig(ON);
    await proof.answerInLinear("Retry Closeout");
    const merged = await proof.waitFor(
      "the checked candidate merges",
      async () => (await proof.itemState()) === "merged",
      120000,
    );
    proof.expect(
      "The installed check runs once with its settings, and then the work merges",
      merged && Bun.deepEquals(runs, [{ round: 1, config: { count: 2 } }]),
      runs,
    );
  },
} satisfies Proof;
