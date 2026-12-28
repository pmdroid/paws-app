import {
  createFetchGitHubClient,
  GITHUB_APP_EVENTS,
  INSTALLATION_PERMISSIONS,
  signAppJwt,
  type GitHubClient,
} from "../github";
import type { InstalledApp } from "./github-installation";
import { createGitHubInstallationCheck } from "./github-installation-check";
import { parsed } from "./github-api";
import { z } from "zod";

const registrationSchema = z.object({
  id: z.number().optional(),
  client_id: z.string().optional(),
});

/* Invariant: What the form for the GitHub App asks GitHub. Paws keeps the sign-in and what it stores. */
export function createGitHubSetupCalls(http: typeof fetch = fetch) {
  const within = (signal: AbortSignal): GitHubClient =>
    createFetchGitHubClient((url, request) => http(String(url), { ...request, signal }));
  const jwt = (app: Pick<InstalledApp, "appId" | "privateKeyPem">) =>
    signAppJwt(app.appId, app.privateKeyPem);
  return {
    permissions: INSTALLATION_PERMISSIONS,
    events: GITHUB_APP_EVENTS,
    async registration(app: Pick<InstalledApp, "appId" | "privateKeyPem">, signal: AbortSignal) {
      const request = { method: "GET" as const, path: "/app", token: jwt(app) };
      const found = parsed(await within(signal).request(request), registrationSchema, "the app");
      return { appId: String(found.id), clientId: found.client_id ?? null };
    },
    async saveWebhookSecret(app: InstalledApp, secret: string, signal: AbortSignal) {
      const answer = await within(signal).request({
        method: "PATCH",
        path: "/app/hook/config",
        token: jwt(app),
        body: { secret },
      });
      return answer.status === 200;
    },
    check: (resolve: (repository: string) => Promise<InstalledApp>) =>
      createGitHubInstallationCheck({ fetch: http, resolve }),
  };
}
export type GitHubSetupCalls = ReturnType<typeof createGitHubSetupCalls>;
