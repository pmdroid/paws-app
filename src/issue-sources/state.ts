import {
  deleteIssueSourceValueSteps,
  issueSourceExternalIdSteps,
  issueSourceLocalIdSteps,
  issueSourceValueSteps,
  linkedIdentityMemberSteps,
  linkIdentitySteps,
  mapIssueSourceIdSteps,
  setIssueSourceValueSteps,
  spendIssueSourceBudgetSteps,
  unlinkIdentitySteps,
  type Db,
  type IssueSourceStateArea,
} from "../db";
import type { IssueSourceIdentities, IssueSourceState, JsonValue } from "../plugins";

/** Encrypts what a plugin keeps with `setSecret`. `name` binds the text to one install and key. */
export type IssueSourceSecrets = {
  seal(name: string, value: string): string;
  open(name: string, text: string): string;
};

const MAX_KEY_LENGTH = 200;
const MAX_VALUE_BYTES = 256 * 1024;

function checkedKey(what: string, key: string): string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH)
    throw new Error(`A source plugin's ${what} must be 1 to ${MAX_KEY_LENGTH} characters.`);
  return key;
}

function checkedValue(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error("A source plugin can only store JSON values.");
  if (Buffer.byteLength(text) > MAX_VALUE_BYTES)
    throw new Error(`A source plugin's stored value can be at most ${MAX_VALUE_BYTES} bytes.`);
  return JSON.parse(text);
}

function wholeNumber(value: number, least: number): boolean {
  return Number.isSafeInteger(value) && value >= least;
}

/** The storage area of one install. A disconnected install reads nothing and stores nothing. */
export function installState(
  db: Db,
  installId: string,
  options: { secrets?: IssueSourceSecrets; now: () => number },
): IssueSourceState {
  const { now } = options;
  const read = (area: IssueSourceStateArea, key: string) =>
    db.run((q) => issueSourceValueSteps(q, installId, area, key));
  const write = (area: IssueSourceStateArea, key: string, value: unknown) =>
    db.transaction((q) => setIssueSourceValueSteps(q, installId, area, key, value, now()));
  const remove = (area: IssueSourceStateArea, key: string) =>
    db.run((q) => deleteIssueSourceValueSteps(q, installId, area, key));
  const sealName = (name: string) => `issue-source:${installId}:${name}`;

  return {
    async cursor(name) {
      const row = await read("cursor", checkedKey("cursor name", name));
      return typeof row?.value === "string" ? row.value : null;
    },
    async setCursor(name, value) {
      checkedKey("cursor name", name);
      if (value === null) await remove("cursor", name);
      else await write("cursor", name, checkedValue(String(value)));
    },
    async get(key) {
      const row = await read("value", checkedKey("key", key));
      return row === undefined ? null : (row.value as JsonValue | null);
    },
    async set(key, value) {
      await write("value", checkedKey("key", key), checkedValue(value));
    },
    async delete(key) {
      await remove("value", checkedKey("key", key));
    },
    async secret(name) {
      const row = await read("secret", checkedKey("secret name", name));
      if (typeof row?.value !== "string") return null;
      if (options.secrets === undefined)
        throw new Error("This Paws has no secret storage for source plugins.");
      return options.secrets.open(sealName(name), row.value);
    },
    async setSecret(name, value) {
      checkedKey("secret name", name);
      if (value === null) return remove("secret", name);
      if (options.secrets === undefined)
        throw new Error("This Paws has no secret storage for source plugins.");
      if (typeof value !== "string" || Buffer.byteLength(value) > MAX_VALUE_BYTES)
        throw new Error("A source plugin's secret must be text of a reasonable size.");
      await write("secret", name, options.secrets.seal(sealName(name), value));
    },
    async mapId(kind, externalId, localId) {
      checkedKey("id kind", kind);
      checkedKey("source id", externalId);
      checkedKey("Paws id", localId);
      await db.transaction((q) =>
        mapIssueSourceIdSteps(q, installId, { kind, externalId, localId, now: now() }),
      );
    },
    localId: (kind, externalId) =>
      db.run((q) => issueSourceLocalIdSteps(q, installId, kind, externalId)),
    externalId: (kind, localId) =>
      db.run((q) => issueSourceExternalIdSteps(q, installId, kind, localId)),
    async spend(name, budget) {
      checkedKey("budget name", name);
      const cost = budget.cost ?? 1;
      if (
        !wholeNumber(budget.limit, 1) ||
        !wholeNumber(budget.windowMs, 1) ||
        !wholeNumber(cost, 1)
      )
        throw new Error("A request budget needs a whole limit, window and cost of at least 1.");
      return db.transaction((q) =>
        spendIssueSourceBudgetSteps(q, installId, {
          name,
          limit: budget.limit,
          windowMs: budget.windowMs,
          cost,
          now: now(),
        }),
      );
    },
  };
}

/** Linked identities of one install: which workspace member a source account is. */
export function installIdentities(
  db: Db,
  install: { id: string; workspaceId: string },
  now: () => number,
): IssueSourceIdentities {
  return {
    async member(externalAccountId) {
      const member = await db.run((q) =>
        linkedIdentityMemberSteps(q, install.id, externalAccountId),
      );
      return member === null ? null : { userId: member.userId };
    },
    async link(externalAccountId, userId) {
      checkedKey("source account id", externalAccountId);
      const linked = await db.transaction((q) =>
        linkIdentitySteps(q, {
          installId: install.id,
          workspaceId: install.workspaceId,
          externalId: externalAccountId,
          userId,
          linkedBy: "plugin",
          now: now(),
        }),
      );
      if (!linked)
        throw new Error(
          "Only an active member can be linked, and not to an account that another member has.",
        );
    },
    async unlink(externalAccountId) {
      await db.run((q) => unlinkIdentitySteps(q, install.id, externalAccountId));
    },
  };
}
