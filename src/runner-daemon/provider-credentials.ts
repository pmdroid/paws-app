import { journalCaught } from "../journal";
import { accessCredentialExpiry } from "../plugins";
import {
  SIGN_IN_REFUSED,
  SIGN_IN_RETRY,
  externalProvider,
  RunnerAgentCredentialFilesSchema,
  RunnerCredentialRefreshReplySchema,
  RUNNER_CREDENTIAL_REFRESH_MS,
  runnerCommandAccount,
  type RunnerAccount,
  type RunnerAgentCredential,
  type RunnerAgentCredentialStore,
  type RunnerCommand,
  type RunnerRefusal,
} from "../runner-protocol";
import { RunnerRequestError, isTemporaryFailure } from "./transport";

export type AgentSignInCode = Extract<RunnerRefusal, "sign_in_refused" | "sign_in_retry">;

export class AgentSignInError extends Error {
  constructor(
    readonly code: AgentSignInCode,
    options?: ErrorOptions,
  ) {
    super(code === "sign_in_refused" ? SIGN_IN_REFUSED : SIGN_IN_RETRY, options);
  }
}

type Target = {
  account: RunnerAccount;
  // Why: The runner asks for the next access this long before the current one ends.
  margin: number;
  install(files: RunnerAgentCredentialStore, received: Files, now: number, replace: boolean): void;
  remove(files: RunnerAgentCredentialStore): void;
};
type Files = NonNullable<RunnerAgentCredential["files"]>;
type Held = {
  target: Target;
  own: boolean;
  version: number;
  expiresAt: number;
  files?: Files;
  pending?: Promise<void>;
};

const BEFORE_START_MS = 60_000;
const OWN_AGENT_MARGIN_MS = 600_000;

function commandTarget(command: RunnerCommand): (Target & { own: boolean }) | null {
  const provider = externalProvider(command);
  const named = runnerCommandAccount(command);
  if (named) {
    const { account, agent } = named;
    return {
      account,
      own: true,
      margin: OWN_AGENT_MARGIN_MS,
      install(files, received, _now, replace) {
        // Why: The account can have another kind of sign-in than the one that a dead turn left here.
        if (replace && !files.busy(account)) files.remove(account, agent);
        files.write(account, agent, RunnerAgentCredentialFilesSchema.parse(received), replace);
      },
      remove(files) {
        if (!files.busy(account)) files.remove(account, agent);
      },
    };
  }
  if (!provider || command.type !== "run" || !command.account) return null;
  const { account } = command;
  const { settingsSnapshotId: _, ...cap } = provider;
  return {
    account,
    own: false,
    margin: BEFORE_START_MS,
    install(files, received, now) {
      const auth = accessCredentialExpiry(received) === null ? "api-key" : "access-only";
      files.writeProvider!(account, { provider: cap, auth, publicFields: {} }, received, now);
    },
    remove: (files) => files.removeProvider?.(account, cap),
  };
}

/* Invariant: Paws alone renews a sign-in. The runner keeps what a turn needs in memory, writes the file of its agent and removes it after the turn. */
export function commandCredentials(
  files: RunnerAgentCredentialStore | undefined,
  now: () => number,
  fetch: (input: {
    commandId: string;
    accountId: string;
    afterVersion?: number;
  }) => Promise<unknown>,
) {
  const deliveries = new Map<string, RunnerAgentCredential>();
  const held = new Map<string, Held>();
  const sharing = ({ target }: Held) =>
    [...held.values()].filter(
      (other) => other.target.account.bindingId === target.account.bindingId,
    );
  function release(id: string) {
    deliveries.delete(id);
    const entry = held.get(id);
    if (!entry) return;
    held.delete(id);
    if (files && !sharing(entry).length && (entry.own || entry.version >= 0))
      try {
        entry.target.remove(files);
      } catch (error) {
        // Why: The turn's result must not fail over this. Each heartbeat tries again to remove what is left.
        journalCaught(error, "provider-credentials.release", null);
      }
  }

  async function prepare(command: RunnerCommand) {
    const { id } = command;
    const target = commandTarget(command);
    if (!target || !files || (!target.own && (!files.writeProvider || !files.removeProvider)))
      throw new AgentSignInError("sign_in_retry");
    const { own, account, margin } = target;
    const entry: Held = held.get(id) ?? { target, own, version: -1, expiresAt: 0 };
    held.set(id, entry);
    if (entry.pending) return entry.pending;
    if (entry.expiresAt > now() + margin) return;
    const install = (reply: RunnerAgentCredential) => {
      if (!reply.files || held.get(id) !== entry) throw Error();
      const newer = sharing(entry).find((other) => other.version > reply.version);
      if (newer && !own) throw Error();
      const received = newer?.files ?? reply.files;
      const expiresAt = accessCredentialExpiry(received) ?? Infinity;
      if (own && expiresAt <= now()) throw Error();
      target.install(files, received, now(), true);
      entry.version = newer?.version ?? reply.version;
      entry.expiresAt = expiresAt;
      entry.files = received;
    };
    const refresh = async () => {
      const initial = deliveries.get(id);
      deliveries.delete(id);
      if (initial?.files) {
        try {
          install(initial);
          if (!own || entry.expiresAt > now() + BEFORE_START_MS) return;
        } catch {
          if (held.get(id) !== entry) throw Error();
        }
      }
      const deadline = performance.now() + RUNNER_CREDENTIAL_REFRESH_MS + 5000;
      while (performance.now() < deadline && held.get(id) === entry) {
        const reply = RunnerCredentialRefreshReplySchema.parse(
          await fetch({
            commandId: id,
            accountId: account.accountId,
            ...(entry.version >= 0 ? { afterVersion: entry.version } : {}),
          }),
        );
        if (reply.state === "ready") return install(reply);
        if (entry.expiresAt > now()) return;
        if (entry.version >= 0 && !own) throw Error();
        await Bun.sleep(250);
      }
      throw Error();
    };
    entry.pending = refresh()
      .catch((error: unknown) => {
        if (error instanceof RunnerRequestError && error.code === "sign_in_refused")
          throw new AgentSignInError("sign_in_refused");
        const transient = isTemporaryFailure(error);
        if (transient && held.get(id) === entry && entry.version >= 0 && entry.expiresAt > now())
          return;
        // Security: An error from a plugin's sign-in can hold the sign-in itself.
        throw new AgentSignInError(
          "sign_in_retry",
          own || transient ? { cause: error } : undefined,
        );
      })
      .finally(() => {
        entry.pending = undefined;
      });
    return entry.pending;
  }
  return {
    prepare,
    release,
    receive(id: string, credential: RunnerAgentCredential) {
      deliveries.set(id, credential);
    },
    carries(id: string) {
      const entry = held.get(id);
      return entry?.own === true && entry.files !== undefined && entry.expiresAt > now();
    },
    /* Why: The worker of another turn can remove the file of this account while this turn starts. */
    restore(id: string) {
      const entry = held.get(id);
      if (files && entry?.own && entry.files)
        entry.target.install(files, entry.files, now(), false);
    },
    /* Why: A turn can end without a release, for example when the runner restarts. */
    tidy(waiting: (id: string) => boolean) {
      for (const id of deliveries.keys()) if (!waiting(id)) deliveries.delete(id);
      for (const [id, entry] of held)
        if (!entry.pending && !waiting(id) && !files?.busy(entry.target.account)) release(id);
      files?.removeIdle?.(
        new Set([...held.values()].map((entry) => entry.target.account.bindingId)),
      );
    },
    cancel() {
      deliveries.clear();
      held.clear();
    },
    forget() {
      deliveries.clear();
      for (const id of held.keys()) release(id);
      files?.removeIdle?.(new Set());
    },
  };
}
