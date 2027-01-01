import { sealSecret } from "../src/credentials";
import type { Db } from "../src/db";
import { activityDetail, closeClosedIssueTasks } from "../src/loop";
import { sessionPageActs } from "../src/session-mirror";
import { createSourceWiring } from "../src/source-wiring";
import { saveTracker } from "./trackers";

const PATHS = { home: "/tmp/paws-wire-sources", secretsDir: "/tmp/paws-wire-sources/secrets" };

type Options = Partial<Parameters<typeof createSourceWiring>[0]>;

export async function wireSources(db: Db, options: Options) {
  const wiring = await createSourceWiring({
    store: db,
    paths: PATHS,
    env: {},
    publicUrl: "https://paws.example.test/",
    runsJobs: true,
    acts: sessionPageActs({ db, send: () => null, submit: () => null, stop: () => null }),
    closeIssue: async (closed) => {
      await closeClosedIssueTasks(db, closed, { notify: () => {} });
    },
    issueSources: [],
    linearWebhooks: false,
    activityDetail,
    ...options,
  });
  if (!wiring.issueIntake) throw new Error("Give the wiring a provider or a source.");
  return { ...wiring, intake: wiring.issueIntake };
}

/* Why: The same with a connectable source, so the source host is there too. */
export async function wireSourceHost(db: Db, options: Options) {
  const { intake, issueSources: host, ...rest } = await wireSources(db, options);
  if (!host) throw new Error("Give the wiring a source.");
  const { secretsDir } = options.paths ?? PATHS;
  const seal =
    options.secrets?.seal ?? ((name: string, value: string) => sealSecret(secretsDir, name, value));
  const saveSettings = (workspaceId: string, name: string, config: Record<string, unknown>) =>
    saveTracker(db, host, seal, workspaceId, name, config);
  return { ...rest, intake, host: { ...host, saveSettings } };
}

export type TestSourceHost = Awaited<ReturnType<typeof wireSourceHost>>["host"];
