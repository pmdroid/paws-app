import { journal, journalCaught } from "./journal";
import { ensureRunnerCoordinator } from "./runner-coordinator";
import type { PawsProcess } from "./index";
import { ensureLayout, loadRunnerControl, pawsPaths, type RuntimeConfig } from "./config";
import { workspaceOrganizationIds, type PawsStore } from "./db";
import { publicTlsProxy, type PublicTls, type TlsRenewal } from "./deployment";
import { createBrowserOnboarding, setupToken as savedSetupToken } from "./onboarding";
import { startServer, type TlsServer } from "./server";
import { isDashboardPage } from "./dashboard-links";

const SETUP_OPEN = 'Setup is open: run "paws setup-link" to get the link';

export async function startBrowserOnboarding(
  runtime: RuntimeConfig,
  tls: PublicTls | undefined,
  start: (server: TlsServer) => Promise<PawsProcess>,
  source: Record<string, string | undefined>,
  database: PawsStore,
  reconnect = false,
  setupPending = false,
): Promise<PawsProcess> {
  const paths = pawsPaths(runtime.env.home);
  ensureLayout(paths);
  const db = database.store;
  let active: PawsProcess | undefined;
  let stopping = false;
  let switching: Promise<void> | undefined;
  let activeAssigned: Promise<void> | undefined;
  let closed = false;
  let failed = false;
  const requests = new Set<Promise<Response>>();
  async function closeDatabase() {
    if (closed) return;
    closed = true;
    await database.close();
  }
  const environmentClient = runtime.linearClientId !== null && !setupPending;
  const setupToken =
    !environmentClient || (!reconnect && (await workspaceOrganizationIds(db, 1)).length === 0)
      ? await savedSetupToken(paths.secretsDir)
      : undefined;
  if (setupToken) {
    journal(SETUP_OPEN);
    console.log(SETUP_OPEN);
  }
  const handle = createBrowserOnboarding({
    setupToken,
    db,
    home: paths.home,
    origin: runtime.publicUrl!,
    clientId: runtime.linearClientId,
    clientSecret: runtime.linearClientSecret,
    environmentClient,
    expectedOrganizationId: runtime.linearOrganizationId,
    reconnect,
    async prepare() {
      const runner = loadRunnerControl(source, runtime.env);
      if (runner && runtime.role !== "worker") await ensureRunnerCoordinator(runner.root);
    },
    installed() {
      setTimeout(() => {
        if (stopping || switching) return;
        const assigned = Promise.withResolvers<void>();
        activeAssigned = assigned.promise;
        switching = (async () => {
          try {
            await Promise.allSettled([...requests]);
            if (stopping) return;
            await closeDatabase();
            active = await start(server);
          } finally {
            assigned.resolve();
          }
          await active?.ready;
        })().catch((caughtError1) => {
          journalCaught(caughtError1, "Paws could not start after Linear authorization.", null);
          failed = true;
        });
      }, 0);
    },
  });
  const server = startServer({
    hostname: runtime.env.host,
    port: runtime.env.port,
    ...(tls ? { tls } : {}),
    ...(publicTlsProxy(source) ? { proxy: true } : {}),
    onboarding(request, client) {
      const path = new URL(request.url).pathname;
      const page = isDashboardPage(path);
      if (stopping || ((switching || failed) && !page))
        return Promise.resolve(
          Response.json({ error: "Paws is starting. Retry shortly." }, { status: 503 }),
        );
      const operation = handle(request, client);
      requests.add(operation);
      return operation.finally(() => requests.delete(operation));
    },
  });
  return {
    env: runtime.env,
    paths,
    server,
    get webhookServer() {
      return active?.webhookServer ?? null;
    },
    async reloadTls(pairs: TlsRenewal) {
      if (active === undefined && activeAssigned !== undefined) await activeAssigned;
      if (active) return active.reloadTls(pairs);
      if (pairs.publicTls === undefined) return false;
      await server.reloadTls(pairs.publicTls);
      return true;
    },
    get store() {
      return active?.store ?? db;
    },
    get sharedObjects() {
      return active?.sharedObjects ?? null;
    },
    ready: Promise.resolve(),
    async stop() {
      stopping = true;
      await switching;
      if (active) await active.stop();
      else await server.stop(true);
      await Promise.allSettled([...requests]);
      await closeDatabase();
    },
  };
}
