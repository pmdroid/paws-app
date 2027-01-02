import { createHash } from "node:crypto";
import { join } from "node:path";
import { readAgentList } from "../../../src/runner-protocol";
import { openRunnerAgents } from "../../../src/runner-runtime";
import { declaredProgram, installPackage } from "../../agent-package";
import { ADMIN_TRAILER, type gitHubOverFetch } from "./github-over-fetch";
import type { OpenedWithGitHub } from "./standalone-github";
import { reachable } from "./standalone-paws";
import { startVmHost, type PawsAddresses } from "./standalone-vms";

export const PRICES = ["https://models.dev", "https://openrouter.ai"];
export const commitFile = (file: string) =>
  `echo 12 > ${file} && git add -A && git commit -q -m 'Count widgets per shelf' -m '${ADMIN_TRAILER}'`;
const AGENT = `
import { createFakeAgentProvider } from "${import.meta.resolve("../../../src/plugins")}";
const agent = createFakeAgentProvider("sample-agent", "plugin");
export default () => ({
  ...agent,
  restoresSessions: false,
  program: ${JSON.stringify(declaredProgram("sample-agent"))},
  definition: {
    ...agent.definition,
    settings: { schemaVersion: 1, scope: "workspace", schema: { type: "object", properties: {} } },
  },
});`;

const PROVIDER = `
import { fakeInferenceProvider } from "${import.meta.resolve("../../../src/plugins")}";
const provider = fakeInferenceProvider("sample-agent");
export default () => ({
  ...provider,
  definition: { ...provider.definition, implementationVersion: "0.2.0" },
});`;

async function packed(id: string, kind: string, name: string, code: string) {
  const version = "0.2.0";
  const manifest = {
    ...{ format: 1, package: `@acme/${name}`, version, id, kind },
    ...{ label: "Sample", apiVersion: 1, needs: [], entry: "plugin.js" },
    sha256: createHash("sha256").update(code).digest("hex"),
  };
  const files = {
    "package/package.json": JSON.stringify({ name: `@acme/${name}`, version }),
    "package/paws-plugin.json": JSON.stringify(manifest),
    "package/plugin.js": code,
  };
  // Why: An archive holds the time it was made, so each one has its own checksum.
  const archive = await new Bun.Archive(files, { compress: "gzip" }).bytes();
  return { package: `@acme/${name}`, name, version, archive };
}

// Why: An agent signs in through its provider, so that one comes first.
export const PACKAGES = [
  await packed("example-inference", "inference-provider", "paws-sample-provider", PROVIDER),
  await packed("sample-agent", "agent-provider", "paws-sample-agent", AGENT),
];

function npm(url: URL): Response | null {
  if (url.origin !== "https://registry.npmjs.org") return null;
  for (const { package: id, name, version, archive } of PACKAGES) {
    if (decodeURIComponent(url.pathname) === `/${id}`) {
      const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
      return Response.json({
        name: id,
        time: { [version]: "2026-11-01T00:00:00Z" },
        versions: { [version]: { dist: { integrity } } },
      });
    }
    if (url.pathname === `/${id}/-/${name}-${version}.tgz`) return new Response(archive);
  }
  return new Response(null, { status: 404 });
}

// Why: The computer's own installer runs as root on a real VM. Here it only writes what that one leaves behind.
function installer(root: string) {
  const agents = openRunnerAgents({
    ...{ base: join(root, "opt"), requests: join(root, "requests.json") },
    status: join(root, "status.json"),
  });
  const done = new Set<string>();
  return {
    ...agents,
    apply(list?: string) {
      agents.apply(list);
      for (const target of list === undefined ? [] : readAgentList(list)) {
        if (target.agent !== "sample-agent" || done.has(target.id)) continue;
        done.add(target.id);
        installPackage(root, target);
      }
    },
  };
}

export const AGENTS = {
  implementer: { agent: "sample-agent", model: null },
  reviewer: { agent: "claude", model: "claude-sonnet-5-6" },
};

type Closers = (() => Promise<unknown>)[];
export async function addMachine(
  { send }: OpenedWithGitHub,
  root: string,
  memberUserId: string,
  closers: Closers,
  command = () => commitFile("widgets.txt"),
) {
  const accounts = "/api/runners/agent-accounts";
  const account = await send(accounts, { agent: "sample-agent" });
  await send(`${accounts}/${account.id}/token`, { token: "sample" }, "PUT");
  // Why: Paws wants a signed-in reviewer before any code work, also where no review is asked.
  const reviewer = await send(accounts, { agent: "claude" });
  await send(`${accounts}/${reviewer.id}/token`, { token: "sk-ant-oat01-fixture" }, "PUT");
  const offered = await send("/api/runners/enrollments", {
    ...{ name: "Home server", kind: "vm_host" },
  });
  const host = await startVmHost({
    ...{ root, token: offered.token, paws: offered.config as PawsAddresses, agents: installer },
    steps: ({ type }) =>
      type === "run" ? [{ type: "terminal", command: "sh", args: ["-c", command()] }] : [],
  });
  closers.unshift(host.stop);
  const { runners } = await send("/api/runners");
  const machine = runners.find(({ name }: { name: string }) => name === "Home server");
  await send(`/api/runners/${machine.id}/status`, { status: "active" });
  const endsAt = Date.now() + 86_400_000;
  await send("/api/settings/issue-vm/grants", { memberUserId, limit: 1, endsAt });
  return host;
}

/* Why: The computer reaches the fake GitHub, npm and the agent's provider. Everything else is refused and noted. */
export function onlyGitHub(
  github: Pick<ReturnType<typeof gitHubOverFetch>, "answer">,
  refused: string[],
): () => void {
  const native = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (["127.0.0.1", "localhost", "0.0.0.0"].includes(url.hostname))
        return await native(input, init);
      const answer = reachable(url) ?? npm(url) ?? (await github.answer(url, init));
      if (answer) return answer;
      refused.push(url.origin);
      throw new Error(`Refused ${url.origin}`);
    },
    { preconnect: native.preconnect },
  );
  return () => void (globalThis.fetch = native);
}
