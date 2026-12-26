import {
  issueSourceInstallsSteps,
  issueSourceValueSteps,
  deleteIssueSourceValueSteps,
  setIssueSourceValueSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { closeCredentialRefreshSteps, openSecret, sealSecret, undecryptable } from "../credentials";
import { readStoredTokenSteps, type StoredLinearToken } from "./oauth";
import { LINEAR_INSTALL_STATE, type Installation } from "./source";

type Sealer = {
  seal(name: string, value: string): string;
  open(name: string, text: string): string;
};

const tokenName = (installId: string) => `issue-source:${installId}:${LINEAR_INSTALL_STATE.token}`;

/* Invariant: The one writer of the Paws Linear sign-in into an install: the sealed token, own-token, the app installation, the mark old readers look for, and no reconnect flag. */
export function* saveLinearSignInSteps(
  q: Q,
  input: {
    installId: string;
    token: StoredLinearToken;
    installation: Installation | null;
    secrets: Sealer;
    now: number;
  },
): Steps<void> {
  const { installId, now } = input;
  const { ownToken, installation, adopted, reconnect } = LINEAR_INSTALL_STATE;
  const text = JSON.stringify({ ...input.token, clientId: null });
  const sealed = input.secrets.seal(tokenName(installId), text);
  yield* setIssueSourceValueSteps(q, installId, "secret", LINEAR_INSTALL_STATE.token, sealed, now);
  const values: [string, unknown][] = [
    [ownToken, true],
    [adopted, now],
  ];
  if (input.installation) values.push([installation, input.installation]);
  for (const [key, value] of values)
    yield* setIssueSourceValueSteps(q, installId, "value", key, value, now);
  yield* deleteIssueSourceValueSteps(q, installId, "value", reconnect);
}

export function* linearSignInTokenSteps(
  q: Q,
  installId: string,
  secrets: Sealer,
): Steps<StoredLinearToken | null> {
  const row = yield* issueSourceValueSteps(q, installId, "secret", LINEAR_INSTALL_STATE.token);
  if (typeof row?.value !== "string") return null;
  return JSON.parse(secrets.open(tokenName(installId), row.value)) as StoredLinearToken;
}

/* Invariant: The connected install that holds the Paws Linear sign-in, found by its mark. */
export function* linearSignInInstallSteps(q: Q) {
  for (const install of yield* issueSourceInstallsSteps(q, null, "linear")) {
    if (install.state !== "connected" || install.revokedAt !== null) continue;
    const mark = yield* issueSourceValueSteps(q, install.id, "value", LINEAR_INSTALL_STATE.adopted);
    if (mark !== undefined) return install;
  }
  return null;
}

export const linearSignInSecrets = (secretsDir: string): Sealer => ({
  seal: (name, value) => sealSecret(secretsDir, name, value),
  open: (name, text) => openSecret(secretsDir, name, text),
});

// Why: Until every Paws has moved the sign-in, it lives either in an install or in the old row.
export function* currentLinearSignInSteps(
  q: Q,
  secretsDir: string,
): Steps<StoredLinearToken | null> {
  const install = yield* linearSignInInstallSteps(q);
  if (install === null) return yield* readStoredTokenSteps(q, secretsDir);
  return yield* linearSignInTokenSteps(q, install.id, linearSignInSecrets(secretsDir));
}

/* Invariant: `unreadable` means a sign-in is saved but its key is gone, so Paws knows that people sign in with Linear and can't ask Linear anything. */
export async function linearSignInState(
  db: Db,
  secretsDir: string,
): Promise<"none" | "saved" | "unreadable"> {
  try {
    const signIn = await db.run((q) => currentLinearSignInSteps(q, secretsDir));
    return signIn === null ? "none" : "saved";
  } catch (error) {
    if (undecryptable(error)) return "unreadable";
    throw error;
  }
}

export async function linearSignInSaved(db: Db, secretsDir: string): Promise<boolean> {
  return (await linearSignInState(db, secretsDir)) !== "none";
}

// Security: Linear rotates the refresh token on use, so once the install holds the sign-in the old row's refresh must not run again.
export function* endOldLinearRefreshSteps(q: Q, secretsDir: string): Steps<boolean> {
  const old = yield* readStoredTokenSteps(q, secretsDir);
  if (old?.refreshToken == null) return true;
  return yield* closeCredentialRefreshSteps(q, "linear", old.refreshToken);
}
