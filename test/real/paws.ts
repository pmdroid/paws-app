import { join, resolve } from "node:path";
import { ensureLayout, pawsPaths } from "../../src/config";
import { openPawsStore } from "../../src/db";
import { startPaws, type StartOptions } from "../../src/index";
import { runPluginCli } from "../../src/plugin-packages";
import { localEnv, openLocalPaws } from "../local-paws";
import { check } from "./steps";
import type { VmAccount } from "./vm-account";

const DAY = 24 * 60 * 60_000;
const NETWORK = "network:tailscale";
export const NETWORK_PORT = 8791;

const packages = resolve(import.meta.dir, "../../packages");
export const ownPlugin = (name: string) => join(packages, `plugin-${name}`);

type Entry = { id: string; revision: number; bindings: { id: string; version: number }[] };
type Options = {
  home: string;
  vms: VmAccount["plugin"];
  tailscaleSecret: string;
  /* Why: The folders of the plugins to install besides the VM provider and its network. */
  plugins?: readonly string[];
  /* Why: The agents that get a stand-in account, which signs in with the agent's own name. */
  accounts?: readonly string[];
  env?: Record<string, string>;
  start?: StartOptions;
};

/* Why: Starts the real Paws in this process with its built-in database, so a test run needs no
 * deployed Paws. Everything goes through the same install and the same API as on a new installation.
 * A home that ran before keeps its data and gets the same settings again.
 */
export async function openRealPaws(options: Options) {
  const { home, vms, start } = options;
  await install(home, [ownPlugin(vms.name), ownPlugin("tailscale"), ...(options.plugins ?? [])]);
  const env = { ...localEnv(home), ...options.env };
  const first = await open(env, start);
  try {
    await configure(first, options);
  } catch (error) {
    await first.stop();
    throw error;
  }
  // Why: Paws gives its network address to runners only after a start that finds the saved key.
  await first.stop();
  return open({ ...env, PAWS_EXECUTION: "remote" }, start);
}

export type RealPaws = Awaited<ReturnType<typeof openRealPaws>>;

/* Security: The port that runners use is open to the network, so another Paws on this computer would
 * hand its work to the run's VM.
 */
export function assertPortFree(port = NETWORK_PORT) {
  try {
    void Bun.serve({ hostname: "0.0.0.0", port, fetch: () => new Response() }).stop(true);
  } catch {
    throw new Error(`Port ${port} is taken. Stop the other Paws on this computer first.`);
  }
}

export async function install(home: string, folders: readonly string[]) {
  const paths = pawsPaths(home);
  ensureLayout(paths);
  const { store, close } = await openPawsStore({ url: null, pgliteDir: paths.pgliteDir });
  const problems: string[] = [];
  try {
    const code = await runPluginCli(
      ["install", ...folders],
      () => {},
      (text) => void problems.push(text),
      async () => ({ store, close: async () => {}, secretsDir: paths.secretsDir }),
    );
    if (code !== 0) throw new Error(`Paws didn't install its plugins: ${problems.join(" ")}`);
  } finally {
    await close();
  }
}

export async function open(env: Record<string, string>, start?: StartOptions) {
  const paws = await startPaws(env, start);
  try {
    await paws.ready;
    const { request, session, origin, cookie } = await openLocalPaws(paws.server);
    const send = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
      const answer = await request(path, {
        method,
        ...(body ? { body: JSON.stringify(body) } : {}),
        headers: { "content-type": "application/json" },
      });
      const text = await answer.text();
      if (!answer.ok) throw new Error(`Paws answered ${answer.status} to ${path}: ${text}`);
      return JSON.parse(text);
    };
    const { store, stop } = paws;
    const { userId, workspaceId } = session;
    return { store, stop, request, send, origin, cookie, userId, workspaceId };
  } catch (error) {
    await paws.stop();
    throw error;
  }
}

async function configure(paws: RealPaws, options: Options) {
  const { send } = paws;
  const { vms, tailscaleSecret, accounts = [] } = options;
  const settings = "/api/settings/plugins";
  const provider = `vm-provider:${vms.name}`;
  const entry = async (id: string): Promise<Entry> => {
    const { entries } = (await send(settings)) as { entries: Entry[] };
    const found = entries.find((one) => one.id === id);
    check(found !== undefined, `Paws doesn't show ${id} in its settings.`);
    return found;
  };
  const save = async (id: string, slot: string, secret: string) => {
    const version = (await entry(id)).bindings.find((one) => one.id === slot)?.version ?? 0;
    await send(settings, { id, slot, version, secret });
  };
  const { revision } = await entry(provider);
  await send(settings, { id: provider, expectedRevision: revision, values: vms.values }, "PUT");
  await save(provider, "token", vms.key);
  await useOnly(paws, vms.name);
  await save(NETWORK, "credential", tailscaleSecret);
  await allowWork(paws, accounts);
}

/* Why: The test repository allows every provider that runs can use. A kept home may still have the key of an earlier run's provider, and Paws would choose between both. */
async function useOnly({ send }: RealPaws, name: string) {
  const settings = "/api/settings/plugins";
  const { plugins } = (await send("/api/settings/vm-providers")) as {
    plugins: { id: string; status: { set: boolean } }[];
  };
  const { entries } = (await send(settings)) as { entries: Entry[] };
  for (const other of plugins.filter(({ id, status }) => status.set && id !== name)) {
    const id = `vm-provider:${other.id}`;
    const token = entries.find((one) => one.id === id)?.bindings.find((one) => one.id === "token");
    if (token) await send(settings, { id, slot: "token", version: token.version }, "DELETE");
  }
}

/* Why: Work starts only with a signed-in agent, and only for a member who may use VMs. */
export async function allowWork({ send, userId }: RealPaws, accounts: readonly string[]) {
  const path = "/api/runners/agent-accounts";
  for (const agent of accounts) {
    const listed = (await send(path)) as { accounts: { id: string; agent: string }[] };
    const account =
      listed.accounts.find((one) => one.agent === agent) ?? (await send(path, { agent }));
    await send(`${path}/${account.id}/token`, { token: agent }, "PUT");
  }
  const endsAt = Date.now() + DAY;
  await send("/api/settings/issue-vm/grants", { memberUserId: userId, limit: 1, endsAt });
}
