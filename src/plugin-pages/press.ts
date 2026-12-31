import { storable } from "../core";
import type {
  PluginPressRequest,
  PluginPressResponse,
  PluginPressResult,
  PluginPressEntry,
} from "../dashboard";
import {
  auditWorkspaceAccessSteps,
  finishPluginPressSteps,
  pluginPageRowSteps,
  pluginPressSteps,
  pluginRowPressesSteps,
  startPluginPressSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type StoredPluginRow,
} from "../db";
import { bounded } from "../extensions";
import { journal } from "../journal";
import { checkRow, rowHash } from "../plugin-packages";
import { pluginIdOf } from "../plugin-settings";
import { PluginProcessEnded, type DataPart, type PageButton, type Press } from "../plugins";
import { redactAgentText } from "../runner-protocol";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import {
  fits,
  NO_ROW,
  openPage,
  PageProblem,
  rowViewsSteps,
  type OpenPage,
  type PageOptions,
  type Reader,
} from "./read";

export type PageAccess = Readonly<{
  principal: Pick<WorkspacePrincipal, "workspaceId" | "userId" | "role">;
  sessionIds: readonly string[];
}>;

const PRESS_MS = 20_000;
const POLL_MS = 200;
const MAX_TEXT = 400;
const HISTORY = 50;

const CONFLICT: PluginPressResult = {
  kind: "conflict",
  message:
    "This row changed in the meantime. Nothing was saved. Check the newer row and try again.",
};
const FAILED: PluginPressResult = {
  kind: "failed",
  message: "The plugin couldn't finish this. Check the row before you try again.",
};
const UNCERTAIN: PluginPressResult = {
  kind: "uncertain",
  message:
    "The plugin didn't finish this, so nobody knows what it did. Check the row before you try again.",
};

/* Security: The plugin's own words reach a person only here, short and without the secrets that it read. */
function resultOf(pressed: unknown, secrets: readonly string[]): PluginPressResult {
  const { kind, message, reason } = (pressed ?? {}) as Readonly<Record<string, unknown>>;
  const words = (text: unknown) =>
    typeof text === "string" ? storable(redactAgentText(text, secrets), MAX_TEXT) : null;
  if (kind === "saved" || kind === "exists") return { kind: "saved", message: null };
  if (kind === "changed") return CONFLICT;
  if (kind === "done") return { kind, message: words(message) };
  if (typeof reason === "string") return { kind: "refused", message: words(reason) };
  throw new Error("The button gave no answer that Paws knows.");
}

async function run(
  { extensions, pressMs = PRESS_MS }: PageOptions,
  { installed, of }: OpenPage,
  button: PageButton,
  row: StoredPluginRow,
  { id, form, button: name }: PluginPressRequest,
  userId: string,
  values: Parameters<PageOptions["extensions"]["pawsOf"]>[1]["values"],
): Promise<PluginPressResult> {
  const secrets: string[] = [];
  const signal = AbortSignal.timeout(pressMs);
  const place = { repository: row.scope || null };
  const collection = installed.extension.data!.find(({ name: one }) => one === of.collection)!;
  /* Security: Work starts only with this very object, once, and only while the button runs. */
  let press: Press | null = null;
  const take = (shown: unknown) => {
    if (press === null || shown !== press) return null;
    press = null;
    return { userId, collection, key: row.rowKey, revision: row.revision };
  };
  const paws = extensions.pawsOf(
    installed,
    { workspaceId: of.workspaceId, place, values, signal, take },
    secrets,
  );
  const { data } = paws as unknown as { data: DataPart };
  try {
    return await bounded(signal, async () => {
      const seen = await data.get(collection, row.rowKey);
      if (seen?.revision !== row.revision) return CONFLICT;
      /* Security: A plugin that answers too late must not write any more. */
      const change = async (patch: object) => {
        signal.throwIfAborted();
        return data.change(collection, row.rowKey, row.revision, patch);
      };
      press = Object.freeze({ id, row: seen, form, change });
      return resultOf(await button.run(paws, press), secrets);
    });
  } catch (error) {
    const ended = error instanceof PluginProcessEnded;
    // Security: The plugin's own words can quote the row or what the person typed.
    const reason = signal.aborted ? "too slow" : ended ? "process ended" : "failed";
    journal(`plugin page press failed plugin=${of.plugin} button=${name} result=${reason}`);
    return signal.aborted || ended ? UNCERTAIN : FAILED;
  } finally {
    press = null;
  }
}

export async function pressButton(
  options: PageOptions,
  { principal: { workspaceId, userId }, sessionIds }: PageAccess,
  plugin: string,
  request: PluginPressRequest,
): Promise<PluginPressResponse> {
  const { store, extensions, pressMs = PRESS_MS } = options;
  const { id, ...what } = request;
  const member = await store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
  if (!workspaceMemberUsable(member))
    throw new PageProblem("no_access", "You no longer have access to this workspace.");
  const admin = isWorkspaceAdmin(member.role);
  const reader = { ...{ workspaceId, userId, admin }, keys: sessionIds };
  const open = await openPage(options, reader, plugin);
  const answer = async (result: PluginPressResult) => {
    const row = await store.run(function* (q) {
      const found = yield* pluginPageRowSteps(q, open.of, reader, request.row);
      return found && (yield* rowViewsSteps(q, open, reader, [found], null))[0]!;
    });
    return { result, page: open.view, row };
  };

  const requestHash = rowHash({ plugin, ...what });
  /* Why: The first request can still run, for example after the browser lost its connection. */
  const pastResult = async (): Promise<PluginPressResult | null> => {
    const giveUp = Date.now() + pressMs + POLL_MS;
    for (;;) {
      const past = await store.run((q) => pluginPressSteps(q, workspaceId, id));
      if (!past) return null;
      if (past.userId !== userId || past.requestHash !== requestHash)
        throw new PageProblem("refused", "This press was already used. Open the row again.");
      if (past.result) return past.result as PluginPressResult;
      if (Date.now() > Math.min(giveUp, past.createdAt + pressMs + POLL_MS)) return UNCERTAIN;
      await Bun.sleep(POLL_MS);
    }
  };
  const past = await pastResult();
  if (past) return answer(past);

  const { buttons = {} } = open.page;
  const button = Object.hasOwn(buttons, request.button) ? buttons[request.button] : undefined;
  if (!button) throw new PageProblem("refused", "This button is gone. Open the page again.");
  if (button.adminOnly && !reader.admin)
    throw new PageProblem("no_access", "Only an admin can use this button.");
  const row = await store.run((q) => pluginPageRowSteps(q, open.of, reader, request.row));
  if (!row) throw new PageProblem("no_row", NO_ROW);
  if (row.revision !== request.revision) return answer(CONFLICT);
  if (!fits(button, row))
    throw new PageProblem("refused", "This button doesn't fit the row as it is now.");
  const schema = button.form ?? { type: "object", additionalProperties: false };
  const form = checkRow({ name: request.button, version: 1, schema }, request.form);
  if ("kind" in form)
    throw new PageProblem("invalid", "Something in the form is missing or doesn't fit.");
  const ready = await extensions.ready(workspaceId, open.installed);
  if (typeof ready === "string")
    throw new PageProblem(
      "refused",
      "An admin has to finish the settings of this plugin before its buttons work.",
    );

  const { package: name } = open.installed;
  const now = Date.now();
  const started = await store.transaction(function* (q) {
    const first = yield* startPluginPressSteps(q, {
      ...{ workspaceId, id, userId, package: name, plugin, button: request.button },
      ...{ rowId: row.id, requestHash, createdAt: now },
    });
    if (first)
      yield* auditWorkspaceAccessSteps(q, {
        ...{ workspaceId, userId, action: "plugin.page.pressed", now },
        subject: `${pluginIdOf(open.installed.extension.definition)} ${request.button} row ${row.id}`,
      });
    return first;
  });
  if (!started) return answer((await pastResult()) ?? UNCERTAIN);
  const result = await run(options, open, button, row, request, userId, ready.values);
  await store.run((q) => finishPluginPressSteps(q, workspaceId, id, result));
  return answer(result);
}

export async function readRow(options: PageOptions, open: OpenPage, reader: Reader, id: number) {
  const found = await options.store.run(function* (q) {
    const stored = yield* pluginPageRowSteps(q, open.of, reader, id);
    if (!stored) return null;
    const [row] = yield* rowViewsSteps(q, open, reader, [stored], null);
    return {
      row: row!,
      presses: yield* pluginRowPressesSteps(q, reader.workspaceId, id, HISTORY),
    };
  });
  if (!found) throw new PageProblem("no_row", NO_ROW);
  const { buttons = {} } = open.page;
  return {
    ...{ page: open.view, row: found.row },
    presses: found.presses.map(({ button, result, at, person }): PluginPressEntry => ({
      ...{ at, person, button: buttons[button]?.label ?? button },
      kind: (result as PluginPressResult | null)?.kind ?? "uncertain",
    })),
  };
}
