import type { ChangeState, CodeHost, HostCheck } from "../../src/plugins";

export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);

export const known = <T>(value: T) => ({ known: true, value }) as const;
export const unread = { known: false, reason: "The host didn't answer." } as const;

export function hostCheck(name: string, state: HostCheck["state"], more: Partial<HostCheck> = {}) {
  return {
    name,
    state,
    app: "github-actions",
    thirdParty: false,
    url: null,
    run: null,
    startedAt: null,
    completedAt: null,
    ...more,
  } satisfies HostCheck;
}

/* Why: A change that may merge. Each test spoils one part of it. */
export function changeState(parts: Partial<ChangeState> = {}): ChangeState {
  return {
    change: {
      ref: { repository: "acme/app", number: 7 },
      url: "https://code.example/acme/app/7",
      title: "Change",
      body: "",
      state: "open",
      author: null,
      head: { branch: "paws/ENG-7", commit: HEAD },
      base: { branch: "main", commit: BASE },
      mergeCommit: null,
      createdAt: 0,
    },
    checks: known([hostCheck("test", "passed")]),
    missingRuns: known([]),
    baseChecks: known([]),
    headPushedAt: null,
    review: known("none"),
    merges: known("clean"),
    behindBase: known(false),
    openThreads: known([]),
    rules: known({ upToDate: false, queue: false, requiredChecks: [] }),
    ...parts,
  };
}

/* Invariant: A call that a test didn't set up fails the test. */
export function stubHost(parts: Partial<CodeHost>): CodeHost {
  return new Proxy(parts as CodeHost, {
    get(target, name) {
      if (name in target) return Reflect.get(target, name) as unknown;
      if (
        ["review", "checkLogs", "checkRuns", "mergeQueue", "updateBranch", "threads"].includes(
          String(name),
        )
      )
        return undefined;
      throw new Error(`The test's code host has no ${String(name)}.`);
    },
  });
}
