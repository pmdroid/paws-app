import type { Connections } from "../connections";
import type { Db } from "../db";
import { openSentryApi, sentryApp, type SentryFetch } from "./api";
import { createSentryRoutes } from "./routes";
import { openSentryService } from "./service";

export {
  fakeSentryApi,
  openSentryApi,
  type FakeSentry,
  type SentryApi,
  type SentryApp,
} from "./api";
export {
  SENTRY_CALLBACK_PATH,
  SENTRY_STATUS_PATH,
  SENTRY_WEBHOOK_PATH,
  createSentryRoutes,
  sentrySignature,
} from "./routes";
export { openSentryService, type SentryService } from "./service";

export function sentryRoutes(options: {
  db: Db;
  connections: Connections;
  env: Record<string, string | undefined>;
  enabled: () => Promise<boolean>;
  origin: string;
  fetch?: SentryFetch;
}) {
  const app = () => sentryApp(options.env);
  const api = openSentryApi({ app, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const service = openSentryService({ db: options.db, connections: options.connections, api });
  return createSentryRoutes({ ...options, app, api, service });
}
