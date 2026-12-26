import { join } from "node:path";
import { secretFileExists } from "../credentials";
import { keepLinearSignInSteps, type Db } from "../db";

// Invariant: Only Linear sign-in writes these. `linear-client.json` isn't one of them, because Settings can save that for the Linear plugin.
const LINEAR_SIGN_IN_FILES = [
  "linear-oauth.json",
  "linear-browser-client.json",
  "linear-setup-pending",
];

/* Security: How people sign in when `PAWS_SIGN_IN` is not set. A Paws that already signs in with Linear keeps that, so the default never locks anyone out. */
export async function defaultSignIn(
  store: Db,
  secretsDir: string,
  linearSignInSaved: boolean,
): Promise<"linear" | "github"> {
  const saved =
    linearSignInSaved ||
    LINEAR_SIGN_IN_FILES.some((name) => secretFileExists(join(secretsDir, name)));
  return (await store.transaction((q) => keepLinearSignInSteps(q, saved))) ?? "github";
}
