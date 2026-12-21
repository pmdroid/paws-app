import { syncSteps, type Steps, type WorkItemRecord } from "../db";
import type { GitHubDenial, GitHubIntegration } from "./github-integration";

/**
 * A workspace GitHub App installation for tests. `installed` and `permitted` answer the checks;
 * a `GitHubDenial` in `permitted` denies with that reason. Every check is recorded in `checks`,
 * and every member read in `authorizations` with whether it was fresh.
 */
export class FakeGitHubIntegration implements GitHubIntegration {
  installed = true;
  permitted: boolean | GitHubDenial = true;
  recoveryUrl = "http://127.0.0.1:8787/dashboard/settings/integrations";
  admins: string[] = [];
  readonly checks: { itemId: string; kind: "installation" | "member" }[] = [];
  readonly authorizations: { itemId: string; fresh: boolean }[] = [];

  constructor(overrides: Partial<GitHubIntegration> = {}) {
    Object.assign(this, overrides);
  }

  async check(item: WorkItemRecord, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    this.checks.push({ itemId: item.id, kind: "installation" });
    return this.installed;
  }

  async authorize(
    item: WorkItemRecord,
    signal: AbortSignal,
    options: { fresh: boolean },
  ): Promise<boolean | GitHubDenial> {
    signal.throwIfAborted();
    this.checks.push({ itemId: item.id, kind: "member" });
    this.authorizations.push({ itemId: item.id, fresh: options.fresh });
    return this.permitted;
  }

  administrators(): Steps<readonly string[]> {
    return syncSteps(() => this.admins);
  }

  identity(): Steps<string> {
    return syncSteps(() => "workspace-app");
  }
}
