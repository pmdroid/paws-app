import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitHub } from "../packages/plugin-github/src";
import { codeHostRuntime } from "../src/code-host";
import { setJournalSink } from "../src/journal";
import type { CodeHost, CodeHostApp } from "../src/plugins";
import type { RunnerRequestLabels } from "../src/runner-control";
import type { RunnerCommand } from "../src/runner-protocol";
import { createCodeHostReadHttp } from "../src/runner-repository-access";
import { RunnerWorkFencedError } from "../src/runner-work";
import { SERVER_TLS } from "./fixtures/server-tls";
import { runnerToken, runnerTokenHash, serveRunners } from "./runner-address";

export const READ_TOKEN = "ghs_standInReadToken0123456789";
export const READ_GRANT = "g".repeat(43);
export const JOB_LOG = "https://logs.example.invalid/job?sig=1";

export const createReadApp = (): CodeHostApp & { installationId: string } => ({
  appId: "1",
  clientId: "client",
  installationId: "2",
  privateKeyPem: generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey,
});

type Asked = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
};

/* Invariant: GitHub as the agent's `gh` sees it. The real one is never asked. */
export function standInGitHub(answer: (asked: Asked) => Response | Promise<Response>) {
  const real = globalThis.fetch;
  const asked: Asked[] = [];
  const minted: unknown[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (new URL(url).hostname === "localhost") return real(input, init);
    const body = String(init?.body ?? "");
    if (url.endsWith("/access_tokens")) {
      const { permissions, repositories } = JSON.parse(body);
      minted.push({ url, permissions, repositories });
      return Response.json(
        {
          token: READ_TOKEN,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          repository_selection: "selected",
          repositories: [{ name: repositories[0], full_name: `acme/${repositories[0]}` }],
          permissions,
        },
        { status: 201 },
      );
    }
    const headers = Object.fromEntries(new Headers(init?.headers));
    const request = { method: init?.method ?? "GET", url, headers, body };
    asked.push(request);
    init?.signal?.throwIfAborted();
    return answer(request);
  }) as typeof fetch;
  return { asked, minted, restore: () => void (globalThis.fetch = real) };
}

export function gitHubRead(app: () => CodeHostApp): NonNullable<CodeHost["agentRead"]> {
  return gitHub.connect({ resolve: async () => app(), host: codeHostRuntime }).access.agentRead;
}

/* Invariant: The runner's side of Paws with its real listener, one run and the code host it is given. */
export async function openCodeHostRead(read: CodeHost["agentRead"]) {
  const root = mkdtempSync(join(tmpdir(), "paws-host-read-"));
  const journal: string[] = [];
  const observed: RunnerRequestLabels[] = [];
  const state = { ended: false };
  const restoreJournal = setJournalSink((line) => journal.push(line));
  const http = createCodeHostReadHttp({
    read,
    work: {
      async authorizeAsync({ runId, generation, runnerId, token }) {
        if (runnerId !== "runner" || token !== READ_GRANT) throw new Error("denied");
        if (state.ended || generation !== 1) throw new RunnerWorkFencedError("fenced");
        const command = {
          type: runId === "review" ? "review" : "run",
          repository: { id: "acme/widgets" },
          ...(runId === "conversation" ? {} : { githubRead: true }),
        };
        return { command: command as RunnerCommand, branch: "paws/one" } as never;
      },
    },
  });
  const listener = await serveRunners({
    log: (line) => journal.push(line),
    authorize: async (tokenHash) => (tokenHash === runnerTokenHash() ? { id: "runner" } : null),
    observe: (labels) => observed.push(labels),
    route: async (request, { id }) =>
      (await http(request, id)) ?? new Response(null, { status: 404 }),
  });
  return {
    root,
    http,
    state,
    journal,
    observed,
    token: runnerToken(),
    serverCa: SERVER_TLS.cert,
    origin: listener.origin,
    async close() {
      await listener.stop();
      restoreJournal();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
