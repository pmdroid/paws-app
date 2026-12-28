import {
  API_KEY_FILE,
  PROVIDER_ACCESS_FILE,
  providerAccessEnd,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";
import type { AgentRunnerSide } from "./agent-runner-api";

type Files = RunnerAgentCredentialFiles;

const text = (data: string) => Buffer.from(data, "base64").toString();

export function signInModes({ signIn }: AgentRunnerSide): string[] {
  return [...signIn.first, API_KEY_FILE, signIn.stored];
}

export function signInFiles(side: AgentRunnerSide): string[] {
  const { own, state } = side.signIn;
  return [...new Set([...signInModes(side), ...(own ? [own] : []), ...(state ? [state] : [])])];
}

/* Security: Paws can't renew a sign-in that an agent saved itself. A runner can use its access until it ends, without the token that renews it. */
export function withoutRenewal(
  sides: readonly AgentRunnerSide[],
  files: Files,
): { files: Files; expiresAt: number | null } | null {
  for (const { signIn } of sides) {
    const file = files.find(({ path }) => path === signIn.own);
    if (!file || !signIn.limitOwn) continue;
    let auth: unknown;
    try {
      auth = JSON.parse(text(file.data));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!auth || typeof auth !== "object") throw new Error("Invalid stored sign-in");
    const expiresAt = signIn.limitOwn(auth);
    const data = Buffer.from(JSON.stringify(auth)).toString("base64");
    return { files: files.map((entry) => (entry === file ? { ...file, data } : entry)), expiresAt };
  }
  return null;
}

export function signInEnd(sides: readonly AgentRunnerSide[], files: Files): number | null {
  if (files.some(({ path }) => path === PROVIDER_ACCESS_FILE)) return providerAccessEnd(files);
  const own = withoutRenewal(sides, files);
  if (own) return own.expiresAt;
  for (const { signIn } of sides)
    for (const { path, data } of files) {
      const end = signIn.expiresAt(path, text(data));
      if (end !== null) return end;
    }
  return null;
}
