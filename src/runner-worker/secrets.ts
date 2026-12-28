import { ALLOWED_AGENT_ENV } from "../acp";
import { z } from "zod";
import { RUN_SECRET_MIME, type RunnerCommand } from "../runner-protocol";
// Security: Check both indices against the signed manifest before removing either file.
export function checkoutInputs<T>(command: Extract<RunnerCommand, { type: "run" }>, files: T[]) {
  return files.filter(
    (_, index) => index !== command.skillsInputId && index !== command.secrets?.fileId,
  );
}
export function targetEnvironments(
  command: RunnerCommand,
  files: readonly { bytes: Uint8Array; mimeType: string }[],
) {
  const env = {
    checks: {} as Record<string, string>,
    preview: {} as Record<string, string>,
    agent: {} as Record<string, string>,
  };
  const spec = "secrets" in command ? command.secrets : undefined;
  if (!spec) return env;
  const file = files[spec.fileId];
  if (!file || file.mimeType !== RUN_SECRET_MIME) throw new Error("Missing run secret input");
  const values = (() => {
    try {
      return z
        .record(
          z.string(),
          z
            .string()
            .min(1)
            .max(65536)
            .refine((v) => !v.includes("\0")),
        )
        .parse(JSON.parse(Buffer.from(file.bytes).toString("utf8")));
    } catch {
      throw new Error("Invalid run secret input");
    }
  })();
  for (const [name, targets] of Object.entries(spec.targets)) {
    if (
      !values[name] ||
      ALLOWED_AGENT_ENV.includes(name) ||
      /^(?:PORT$|HOST$|BUN_|NODE_|PYTHON|RUBYOPT|PERL5OPT|SHELLOPTS|LD_|BASH_ENV$|ENV$|NODE_OPTIONS$|PAWS_|OP_SERVICE_ACCOUNT_TOKEN$|GIT_|GH_|GITHUB_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|OPENCODE_)/.test(
        name,
      )
    )
      throw new Error("Invalid or reserved run secret name");
    for (const target of targets) env[target][name] = values[name];
  }
  return env;
}
