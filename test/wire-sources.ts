import type { Db } from "../src/db";
import { activityDetail, closeClosedIssueTasks } from "../src/loop";
import { sessionPageActs } from "../src/session-mirror";
import { createSourceWiring } from "../src/source-wiring";

type Options = Partial<Parameters<typeof createSourceWiring>[0]>;

/** The wiring Paws runs with, over a test's database and fake sources. */
export async function wireSources(db: Db, options: Options) {
  const wiring = await createSourceWiring({
    store: db,
    paths: { home: "/tmp/paws-wire-sources", secretsDir: "/tmp/paws-wire-sources/secrets" },
    env: {},
    publicUrl: "https://paws.example.test/",
    runsJobs: true,
    acts: sessionPageActs({ db, send: () => null, submit: () => null, stop: () => null }),
    closeIssue: async (closed) => {
      await closeClosedIssueTasks(db, closed, { notify: () => {} });
    },
    connectionChanged: async () => {},
    issueSources: [],
    linearWebhooks: false,
    activityDetail,
    linearClient: async () => ({ clientId: null, clientSecret: null }),
    ...options,
  });
  if (!wiring.issueIntake) throw new Error("Give the wiring a provider or a source.");
  return { ...wiring, intake: wiring.issueIntake };
}

/** The same with a connectable source, so the source host is there too. */
export async function wireSourceHost(db: Db, options: Options) {
  const { intake, issueSources: host, ...rest } = await wireSources(db, options);
  if (!host) throw new Error("Give the wiring a source.");
  return { ...rest, intake, host };
}
