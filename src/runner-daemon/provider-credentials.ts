import {
  PLUGIN_SIGN_IN,
  PLUGIN_RETRY,
  accessCredentialExpiry,
  agentCredentialContext,
  openForRunner,
  RunnerCredentialRefreshReplySchema,
  RUNNER_CREDENTIAL_REFRESH_MS,
  type RunnerAgentCredential,
  type RunnerAgentCredentialStore,
  type RunnerCommand,
} from "../runner-protocol";
import { RunnerRequestError, RunnerTransportError } from "./transport";

export function providerCredentials(
  files: RunnerAgentCredentialStore | undefined,
  key: () => string,
  now: () => number,
  fetch: (input: {
    commandId: string;
    accountId: string;
    afterVersion?: number;
  }) => Promise<unknown>,
) {
  const deliveries = new Map<string, RunnerAgentCredential>();
  type Run = Extract<RunnerCommand, { type: "run" }>;
  const held = new Map<
    string,
    { command: Run; version: number; expiresAt: number; pending?: Promise<void> }
  >();
  function release(id: string) {
    deliveries.delete(id);
    const entry = held.get(id);
    if (!entry) return;
    held.delete(id);
    const { account, provider } = entry.command;
    if (
      !account ||
      !provider ||
      [...held.values()].some((other) => other.command.account?.bindingId === account.bindingId)
    )
      return;
    const { program: _program, settingsSnapshotId: _, ...cap } = provider;
    if (entry.version >= 0) files?.removeProvider?.(account, cap);
  }

  async function prepare(command: Run) {
    const { id, account, provider } = command;
    if (!account || !provider || !files?.writeProvider || !files.removeProvider)
      throw Error(PLUGIN_RETRY);
    const entry = held.get(id) ?? { command, version: -1, expiresAt: 0, pending: undefined };
    held.set(id, entry);
    if (entry.pending) return entry.pending;
    if (entry.expiresAt > now() + 60_000) return;
    const { program: _program, settingsSnapshotId: _, ...cap } = provider;
    const { accountId, bindingId } = account;
    const install = (reply: RunnerAgentCredential) => {
      if (
        !reply.sealed ||
        held.get(id) !== entry ||
        [...held.values()].some(
          (other) =>
            other.command.account?.bindingId === bindingId && other.version > reply.version,
        )
      )
        throw Error();
      const received = JSON.parse(
        openForRunner(key(), reply.sealed, agentCredentialContext(id, accountId, reply.version)),
      );
      const expiry = accessCredentialExpiry(received);
      files.writeProvider!(
        account,
        { provider: cap, auth: expiry === null ? "api-key" : "access-only", publicFields: {} },
        received,
        now(),
      );
      entry.version = reply.version;
      entry.expiresAt = expiry ?? Infinity;
    };
    const refresh = async () => {
      const initial = deliveries.get(id);
      deliveries.delete(id);
      if (initial?.sealed) {
        try {
          install(initial);
          return;
        } catch {
          if (held.get(id) !== entry) throw Error();
        }
      }
      const deadline = performance.now() + RUNNER_CREDENTIAL_REFRESH_MS + 5000;
      while (performance.now() < deadline && held.get(id) === entry) {
        const reply = RunnerCredentialRefreshReplySchema.parse(
          await fetch({
            commandId: id,
            accountId,
            ...(entry.version >= 0 ? { afterVersion: entry.version } : {}),
          }),
        );
        if (reply.state === "wait") {
          if (entry.expiresAt > now()) return;
          if (entry.version >= 0) throw Error();
          await Bun.sleep(250);
          continue;
        }
        if (reply.state !== "ready") throw Error();
        return install(reply);
      }
      throw Error();
    };
    entry.pending = refresh()
      .catch((error: unknown) => {
        if (
          error instanceof RunnerRequestError &&
          error.status === 409 &&
          error.reason === PLUGIN_SIGN_IN
        )
          throw Error(PLUGIN_SIGN_IN);
        const transient =
          error instanceof RunnerTransportError ||
          (error instanceof RunnerRequestError &&
            (error.status >= 500 || [408, 425, 429].includes(error.status)));
        if (transient && held.get(id) === entry && entry.version >= 0 && entry.expiresAt > now())
          return;
        throw Error(PLUGIN_RETRY);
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
    cancel() {
      deliveries.clear();
      held.clear();
    },
    forget() {
      deliveries.clear();
      for (const id of held.keys()) release(id);
    },
  };
}
