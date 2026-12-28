import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useMemorySettings } from "../../src/config";
import { mockGitHubSignInFetch, seedGitHubWorkspace } from "../fixtures/github-sign-in";
import { startServer } from "../../src/server";
import { createWorkspaceAccess, type WorkspaceAccess } from "../../src/workspace";
import { tempStore } from "../pglite";

const root = process.env.PAWS_VERIFY_ROOT;
if (root === undefined) throw new Error("Use scripts/verify-local.ts workspace-serve.");
useMemorySettings(root);
const { db, close } = await tempStore();
await seedGitHubWorkspace(db);
const ready = Promise.withResolvers<WorkspaceAccess>();
const server = startServer({
  hostname: "127.0.0.1",
  port: 0,
  db,
  webhooks: false,
  statusEnv: {},
  workspaceAccess: ready.promise,
  agentSettings: {
    home: root,
  },
});
const origin = `http://127.0.0.1:${server.port}`;
ready.resolve(
  createWorkspaceAccess({
    store: db,
    githubAttributionClient: {
      clientId: "fixture-github",
      clientSecret: "synthetic-browser-secret",
    },
    publicUrl: origin,
    clientId: "fixture-client",
    installedOrganization: null,
    fetch: mockGitHubSignInFetch,
  }),
);
writeFileSync(join(root, "workspace-ui.json"), JSON.stringify({ origin }));
console.log(`Workspace browser fixture: ${origin}/dashboard/`);
const stopped = Promise.withResolvers<void>();
const stop = () => stopped.resolve();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
const deadline = setTimeout(stop, 5 * 60_000);
await stopped.promise;
clearTimeout(deadline);
await server.stop(true);
writeFileSync(
  join(root, "workspace-ui-audit.json"),
  JSON.stringify(
    await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit))),
    null,
    2,
  ),
);
await close();
