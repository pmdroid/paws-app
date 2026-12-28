import {
  connectableRunnersSteps,
  runnerForTokenSteps,
  type Db,
  type RunnerRecord,
} from "../src/db";
import { createRunnerApi } from "../src/runner-control";
import { startEnrollmentListener } from "../src/runner-coordinator/enrollment-listener";
import { workspaceTokenHash } from "../src/workspace";
import { SERVER_TLS } from "./fixtures/server-tls";

export const runnerToken = (letter = "a") => letter.repeat(43);
export const runnerTokenHash = (letter?: string) => workspaceTokenHash(runnerToken(letter));

type ApiOptions<Runner extends { id: string }> = Parameters<typeof createRunnerApi<Runner>>[0];

export function storedRunners(db: Db) {
  return {
    authorize: (tokenHash: string): Promise<RunnerRecord | null> =>
      db.run((q) => runnerForTokenSteps(q, tokenHash)),
    connectable: (runnerIds: readonly string[]) =>
      db.run((q) => connectableRunnersSteps(q, runnerIds)),
  };
}

// Why: Runners join and work through one HTTPS address, so tests serve both through the product's own listener.
export async function serveRunners<Runner extends { id: string }>({
  tls = SERVER_TLS,
  port = 0,
  enroll = async () => new Response(null, { status: 404 }),
  ...options
}: Omit<ApiOptions<Runner>, "connectable"> &
  Partial<Pick<ApiOptions<Runner>, "connectable">> & {
    tls?: { key: string; cert: string };
    port?: number;
    enroll?: (request: Request) => Promise<Response>;
  }) {
  const api = createRunnerApi<Runner>({
    connectable: async (ids) => new Set(ids),
    log: () => {},
    ...options,
  });
  const listener = await startEnrollmentListener(
    { hostname: "127.0.0.1", port, tls },
    { enroll, api: api.fetch },
  );
  return {
    port: listener.port,
    origin: `https://localhost:${listener.port}`,
    reload: listener.reload,
    disconnect: api.disconnect,
    endRevoked: api.endRevoked,
    async stop() {
      await api.stop();
      await listener.stop();
    },
  };
}
