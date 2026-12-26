import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RepositoryAccess } from "../../src/core";
import { claimNextJob, completeJob, type Db } from "../../src/db";
import { publishBundleHandler } from "../../src/runner-backend";
import {
  createLocalRunBundleObjects,
  PUBLISH_BUNDLE_JOB,
  publishStoredBundle,
} from "../../src/runner-bundles";
import type { openRunnerCoordinator } from "../../src/runner-coordinator";

type Coordinator = Awaited<ReturnType<typeof openRunnerCoordinator>>;

// Why: Reads go over smart HTTP as on a real host. Only Paws has this address.
export function serveGitHost(projectRoot: string, home: string) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const backend = Bun.spawn(["/usr/bin/git", "-c", "safe.directory=*", "http-backend"], {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_PROJECT_ROOT: projectRoot,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
          GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        },
        stdin: new Blob([await request.arrayBuffer()]),
        stdout: "pipe",
        stderr: "inherit",
      });
      const answer = Buffer.from(await new Response(backend.stdout).arrayBuffer());
      const end = answer.indexOf("\r\n\r\n");
      const headers = answer
        .subarray(0, end)
        .toString()
        .split("\r\n")
        .map((line) => line.split(": ", 2) as [string, string]);
      return new Response(answer.subarray(end + 4), { headers });
    },
  });
  const access: RepositoryAccess = {
    async gitAccess(repository, mode) {
      const name = "origin.git";
      const url =
        mode === "read" ? `http://127.0.0.1:${server.port}/${name}` : join(projectRoot, name);
      return repository === "fixture/repository"
        ? { state: "ready", value: { url, signIn: null } }
        : { state: "refused", message: `No access to ${repository}` };
    },
    async bot() {
      return { state: "refused", message: "This fixture has no bot" };
    },
  };
  return { access, stop: () => server.stop(true) };
}

export function localRunBundles(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { objects: createLocalRunBundleObjects(directory), key: Buffer.alloc(32, 3) };
}

// Why: What Paws' job loop does with the commits that a runner handed over.
export async function publishHandedOver(
  db: Db,
  coordinator: Coordinator,
  access: RepositoryAccess,
) {
  const bundles = coordinator.runBundles!;
  const handler = publishBundleHandler(
    db,
    async (receipt, publication) => {
      const sealed = (await bundles.receipt(receipt.id, receipt.workspaceId))!;
      await publishStoredBundle(sealed, { bundles, access, ...publication });
    },
    (q, runId, workspace) => coordinator.work.scopeSteps(q, runId, workspace),
  );
  for (;;) {
    const job = await claimNextJob(db, { queues: [PUBLISH_BUNDLE_JOB] });
    if (!job) return;
    await handler(job, {
      signal: new AbortController().signal,
      isCurrent: async () => true,
      // oxlint-disable-next-line require-yield
      *isCurrentSteps() {
        return true;
      },
      extendLease: async () => true,
    });
    await completeJob(db, job);
  }
}
