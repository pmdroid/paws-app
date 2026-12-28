import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runPluginCli } from "../src/plugin-packages";

const root = resolve(import.meta.dir, "..");

const PLUGIN = `
import { definePlugin, type VmProviderPlugin } from "@pmdroid/paws-plugin";



export default function plugin(): VmProviderPlugin {
  return {
    definition: definePlugin({
      kind: "vm-provider", name: "acme-cloud", apiVersion: 1, implementationVersion: "0.1.0",
      needs: [],
      settings: {
        schemaVersion: 1, scope: "workspace",
        schema: { type: "object", additionalProperties: false, properties: { region: { type: "string" } } },
        secrets: [{ id: "token", credentialKind: "api-token", label: "Acme key" }],
        fields: [{ id: "region", label: "Region" }],
      },
    }),
    capabilities: { sleep: true, exec: true, snapshot: false },
    catalogue: { pricesCheckedOn: null, billedWhile: "awake", sizes: () => [], smallest: () => null, price: () => null },
    runnerBootstrap: {
      kind: "remote-exec",
      async install(context) {
        if (context.now() >= context.deadlineAt) throw new Error("timed out");
        await context.begin();
      },
    },
    adapter: {
      async create(name) {
        const reply = await fetch("https://acme.invalid/vms/" + name, { method: "POST" });
        if (!reply.ok)
          throw Object.assign(new Error("refused"), {
            status: reply.status, code: reply.status === 401 ? "unauthorized" : "quota",
          });
        return { name, id: name };
      },
      async status(name) {
        const reply = await fetch("https://acme.invalid/vms/" + name);
        return (await reply.text()) as "running" | "stopped" | "missing";
      },
      async delete(name) {
        const reply = await fetch("https://acme.invalid/vms/" + name, { method: "DELETE" });
        return reply.ok ? "deleted" : "missing";
      },
      async sleep(name) { await fetch("https://acme.invalid/vms/" + name + "/sleep", { method: "POST" }); },
      async wake(name) { await fetch("https://acme.invalid/vms/" + name + "/wake", { method: "POST" }); },
      async exec() { return { exitCode: 0, stdout: "", stderr: "" }; },
    },
  };
}
`;

const CONTRACT = `
import type { VmProviderContract, VmProviderPlugin } from "@pmdroid/paws-plugin";

export default function contract(plugin: VmProviderPlugin): VmProviderContract {
  return (failure) => {
    const vms = new Map<string, string>();
    globalThis.fetch = (async (input: string, init?: { method?: string }) => {
      const [, name = "", action] = new URL(input).pathname.split("/").slice(1).join("/").match(/^vms\\/([^/]+)\\/?(.*)$/) ?? [];
      if (init?.method === "DELETE") return new Response("", { status: vms.delete(name) ? 200 : 404 });
      if (init?.method !== "POST") return new Response(vms.get(name) ?? "missing");
      if (failure && !action) return new Response("", { status: failure === "quota" ? 402 : 401 });
      vms.set(name, action === "sleep" ? "stopped" : "running");
      return new Response("");
    }) as unknown as typeof fetch;
    return { plugin, name: "acme-1" };
  };
}
`;

const ISSUE_SOURCE = `
import { IssueSourceRateLimit, isIssueSourceRateLimit, type IssueSource, type SessionUpdate, type SourceIssue } from "@pmdroid/paws-plugin";
export const receive: IssueSource["receive"] = async () => ({accountId:"workspace", session:true});
export const retry = (err:unknown) => isIssueSourceRateLimit(err) ? err.retryAfterMs : 0;
export const delay = retry(new IssueSourceRateLimit(1234));
export type Update = {issue:SourceIssue, update:SessionUpdate};
`;

const CODE_HOST = `
import { CodeHostError, isCodeHostError, type CodeHostParts, type RepositoryHost, CONTRACT_BRANCH, runCodeHostContract, type CodeHostFixture, type HostAnswer, type GitAccess } from "@pmdroid/paws-plugin";

export const moved = isCodeHostError(new CodeHostError("branch_moved", "Branch moved"));
export type Publication = {connect:CodeHostParts["connect"], push:RepositoryHost["pushBranch"]};
export const branch: "paws/contract" = CONTRACT_BRANCH;
export const access: HostAnswer<GitAccess> = {
  state: "ready",
  value: { url: "https://acme.invalid/widgets.git", signIn: null },
};
export const check = (fixture: CodeHostFixture) => runCodeHostContract(fixture);
`;

test("an author outside this repository writes, builds and checks a VM plugin with the package", async () => {
  const folder = mkdtempSync(join(tmpdir(), "paws-plugin-author-"));
  const sdk = join(folder, "node_modules/@pmdroid/paws-plugin");
  mkdirSync(sdk, { recursive: true });
  const built = Bun.spawnSync([process.execPath, "scripts/build-plugin-sdk.ts", sdk], {
    cwd: root,
  });
  expect(built.stderr.toString()).toBe("");
  expect(built.exitCode).toBe(0);
  expect(readFileSync(join(sdk, "index.js"), "utf8")).not.toContain("drizzle");

  writeFileSync(join(folder, "index.ts"), PLUGIN);
  writeFileSync(join(folder, "contract.ts"), CONTRACT);
  writeFileSync(join(folder, "code-host.ts"), CODE_HOST);
  writeFileSync(join(folder, "issue-source.ts"), ISSUE_SOURCE);
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      name: "acme-cloud-plugin",
      version: "0.1.0",
      type: "module",
      paws: { label: "Acme Cloud", entry: "index.ts", contract: "contract.ts" },
    }),
  );
  writeFileSync(
    join(folder, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "ESNext",
        lib: ["ESNext", "DOM"],
        module: "Preserve",
        moduleResolution: "bundler",
        types: [],
      },
      include: ["*.ts"],
    }),
  );
  const types = Bun.spawnSync([join(root, "node_modules/.bin/tsc"), "-p", folder]);
  expect(types.stdout.toString()).toBe("");

  const originalFetch = globalThis.fetch;
  const out: string[] = [];
  const print = (text: string) => void out.push(text);
  try {
    expect(await runPluginCli(["build", folder], print, print)).toBe(0);
    const code = await runPluginCli(["check", folder], print, print);
    expect(out.join("\n")).not.toContain("FAIL");
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("ok   a VM is created, sleeps, wakes and is deleted once");
  } finally {
    globalThis.fetch = originalFetch;
  }
}, 30_000);
