import { savedSignInFile } from "../config";
import {
  keepLinearSignInSteps,
  linearInstallationKnownSteps,
  storedSignInSteps,
  type Db,
} from "../db";

/* Security: How people sign in when `PAWS_SIGN_IN` is not set. A Paws that already signs in with Linear keeps that, so the default never locks anyone out. The saved Linear sign-in is opened only when nothing else decides. */
export async function defaultSignIn(
  store: Db,
  secretsDir: string,
  linearSignInSaved: () => Promise<boolean>,
): Promise<"linear" | "github"> {
  const stored = await store.run(storedSignInSteps);
  if (stored === "github") return stored;
  const linear =
    stored === "linear" ||
    savedSignInFile(secretsDir) !== null ||
    (await store.run(linearInstallationKnownSteps)) ||
    (await linearSignInSaved());
  if (!linear) return "github";
  await store.transaction(keepLinearSignInSteps);
  return "linear";
}
