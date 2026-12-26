import {
  GOOGLE_AI_PLAN_CREDENTIAL_FILE,
  legacyAgent,
  RUNNER_AGENT_CREDENTIAL_FILES,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";

export const claudeCredentials = Object.freeze({
  id: "claude",
  directory: ".claude",
  stored: ".claude/.credentials.json",
  key: ".paws/api-key.json",
  oauth: ".claude/paws-oauth.json",
  state: ".claude/.claude.json",
  stateForReturn(data: Buffer) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString("utf8"));
    } catch {
      // Security: JSON errors may quote bytes of the credential.
      throw new Error("Invalid Claude account state");
    }
    if (!parsed || typeof parsed !== "object" || !("oauthAccount" in parsed)) return null;
    return Buffer.from(JSON.stringify({ oauthAccount: parsed.oauthAccount }));
  },
});

const codexCredentials = Object.freeze({
  id: "codex",
  stored: ".codex/auth.json",
  key: ".paws/api-key.json",
});

export const openCodeCredentials = Object.freeze({
  id: "opencode",
  stored: ".paws/opencode-credential.json",
  googlePlan: GOOGLE_AI_PLAN_CREDENTIAL_FILE,
  key: ".paws/api-key.json",
});

const profiles = [claudeCredentials, codexCredentials, openCodeCredentials] as const;

// Security: A package can select only its own reserved ID. External providers use the separate access-only file.
export function runnerCredentialProfile(agent: string) {
  if (!legacyAgent(agent) || agent === "grok") throw new Error("Unknown runner credential profile");
  const files = RUNNER_AGENT_CREDENTIAL_FILES[agent];
  const profile = profiles.find((entry) => entry.id === agent)!;
  // Invariant: An account holds one of these at a time. The order says which one wins.
  const modes: readonly string[] =
    profile.id === "claude"
      ? [profile.oauth, profile.key, profile.stored]
      : profile.id === "opencode"
        ? [profile.googlePlan, profile.key, profile.stored]
        : [profile.key, profile.stored];
  return {
    id: agent,
    files,
    profile,
    modes,
    validate(input: RunnerAgentCredentialFiles) {
      const seen = new Set<string>();
      for (const file of input) {
        if (!files.includes(file.path) || seen.has(file.path))
          throw new Error("Agent sign-in is unsafe");
        seen.add(file.path);
      }
      if (profile.id === "claude" && seen.size === 1 && seen.has(profile.state))
        throw new Error("Missing Claude sign-in");
      // Security: A key in the same delivery would bypass the stored sign-in's refresh lease.
      if (seen.has(profile.key) && seen.has(profile.stored))
        throw new Error("Agent sign-in is unsafe");
      if (profile.id === "opencode" && modes.filter((path) => seen.has(path)).length > 1)
        throw new Error("Agent sign-in is unsafe");
      return seen;
    },
  };
}
