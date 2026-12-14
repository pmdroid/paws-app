import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnv, loadRunnerUrl } from "../src/config";
import { consumeWorkspaceBootstrap, putWorkspaceUser, syncWorkspaceMember } from "../src/db";
import { createMemberVmProvisioning, type MemberVmProvisioningSource } from "../src/member-vm";
import { memberVmRunnerControl } from "../src/member-vm-control";
import { createFakeBoat, createFakeExeDev } from "../src/provisioning";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";

const INSTALLER = readFileSync(new URL("../deploy/linux/install.sh", import.meta.url), "utf8");
const VM = "ada-paws";
const RUNNER_URL = "https://runner.example.invalid";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-worker-vm-"));
  const { db, close } = await tempStore();
  closers.push(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  const identity = join(root, "identity");
  const authority = await initializeRunnerAuthority(identity);
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "ada",
    name: "Ada",
    email: "ada@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "org",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", Date.now())),
    now: Date.now(),
  });
  await syncWorkspaceMember(db, {
    workspaceId: workspace.id,
    userId,
    role: "member",
    active: true,
    teamIds: [],
    now: Date.now(),
  });
  const web = createRunnerControl({ store: db, authority, disconnect: () => undefined });
  return { db, root, identity, web, member: { workspaceId: workspace.id, userId } };
}

function provisioning(
  control: ReturnType<ReturnType<typeof memberVmRunnerControl>>,
  runnerUrl: string | null,
) {
  const exeDev = createFakeExeDev();
  exeDev.addVm(VM);
  exeDev.scriptExec(VM, /.*/, {});
  const boat = createFakeBoat();
  const source: MemberVmProvisioningSource = {
    readToken: () => null,
    installer: () => INSTALLER,
    publicUrl: "https://paws.example.invalid",
    runnerUrl,
    runnerControl: async () => control,
    latestRelease: async () => "1.4.0",
    exeDev,
    providers: [boat],
  };
  return { provision: createMemberVmProvisioning(source), exeDev, boat };
}

function staged(commands: string[]) {
  return commands.find((command) => command.includes("runnerApiUrl")) ?? "";
}

test("a worker mints member VM enrollments without the listener and web's listener redeems them", async () => {
  const f = await fixture();
  const control = memberVmRunnerControl({
    store: f.db,
    dispatchRoot: f.identity,
    listener: () => undefined,
  })();
  expect(control?.port).toBeUndefined();
  const { provision, exeDev } = provisioning(control, RUNNER_URL);
  const vm = await provision("exe-dev");
  const minted = await vm.mintEnrollment(f.member, { name: VM });
  const rows = await f.db.run((q) => q.all(q.orm.select().from(q.t.runnerEnrollment)));
  expect(rows.map((row) => row.tokenHash)).toEqual([workspaceTokenHash(minted.token)]);
  await vm.bootstrap.startInstall(VM, minted.token).catch(() => undefined);
  const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
  expect(staged(commands)).toContain(`"runnerApiUrl":"${RUNNER_URL}"`);
  const key = await createRunnerKey(join(f.root, "host"));
  const enrolled = await f.web.enroll({ token: minted.token, name: VM, csr: key.csr });
  expect(enrolled).toEqual(
    expect.objectContaining({ status: "approved", workspaceId: f.member.workspaceId }),
  );
});

test("a worker's issue VM bootstrap points the VM at PAWS_RUNNER_URL", async () => {
  const f = await fixture();
  const control = memberVmRunnerControl({
    store: f.db,
    dispatchRoot: f.identity,
    listener: () => undefined,
  })();
  const { provision, boat } = provisioning(control, RUNNER_URL);
  const { bootstrap } = await provision("boat");
  await boat.createVm(VM);
  boat.setState(VM, "ready");
  await bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
  expect(staged(boat.calls.flatMap((call) => call.command ?? []))).toContain(
    `"runnerApiUrl":"${RUNNER_URL}"`,
  );
});

test("a worker without PAWS_RUNNER_URL refuses to provision and names it", async () => {
  const f = await fixture();
  const control = memberVmRunnerControl({
    store: f.db,
    dispatchRoot: f.identity,
    listener: () => undefined,
  })();
  const { provision, exeDev } = provisioning(control, null);
  for (const provider of ["exe-dev", "boat"] as const)
    await expect(provision(provider)).rejects.toThrow("PAWS_RUNNER_URL");
  expect(exeDev.calls).toHaveLength(0);
});

test("all and web keep the listener's control and port", async () => {
  const f = await fixture();
  const resolve = memberVmRunnerControl({
    store: f.db,
    dispatchRoot: null,
    listener: () => ({ port: 8788, control: f.web }),
  });
  const control = resolve();
  expect(control?.port).toBe(8788);
  for (const [runnerUrl, expected] of [
    [null, "https://paws.example.invalid:8788"],
    [RUNNER_URL, RUNNER_URL],
  ] as const) {
    const { provision, exeDev } = provisioning(control, runnerUrl);
    const vm = await provision("exe-dev");
    await vm.bootstrap.startInstall(VM, "t".repeat(43)).catch(() => undefined);
    const commands = exeDev.calls.map((call) => (call.operation === "execVm" ? call.command : ""));
    expect(staged(commands)).toContain(`"runnerApiUrl":"${expected}"`);
  }
  expect(
    memberVmRunnerControl({ store: f.db, dispatchRoot: null, listener: () => undefined })(),
  ).toBe(null);
});

test("the runner URL is read from the environment for every role", () => {
  const env = loadEnv({ PAWS_HOME: "/tmp/paws-runner-url" });
  expect(
    loadRunnerUrl({ PAWS_RUNNER_HOST: "runner.example.invalid", PAWS_RUNNER_URL: RUNNER_URL }, env),
  ).toBe(RUNNER_URL);
  expect(loadRunnerUrl({}, env)).toBeNull();
});
