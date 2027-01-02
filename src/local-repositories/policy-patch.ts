import { loadMemoryPolicy } from "../closeout-spec";
import { parseRepositoryConfig, REPOSITORY_CONFIG_PATH } from "../repository-config";

type Profile = { agent: string; model: string | null };
export type PolicyProposal = {
  head: string;
  implementer?: Profile;
  reviewer?: Profile;
  command?: string[];
};

/* Invariant: The patch can only create files. No checkout, ref or work item is changed by a preview. */
function addition(path: string, content: string) {
  const lines = content.trimEnd().split("\n");
  return [
    "diff --git a/" + path + " b/" + path,
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/" + path,
    "@@ -0,0 +1," + lines.length + " @@",
    ...lines.map((line) => "+" + line),
    "",
  ].join("\n");
}

export function previewPolicyPatch(
  proposal: PolicyProposal,
  missing: { config: boolean; checks: boolean },
  /* Why: The file must name them, and the person reads them in the patch before approving it. */
  vmProviders: readonly string[],
) {
  let patch = "";
  const files = new Map<string, Uint8Array>();
  if (missing.config) {
    const { implementer, reviewer } = proposal;
    if (!implementer || !reviewer) return { error: "Choose an implementer and reviewer." };
    const profile = ({ agent, model }: Profile) =>
      "    agent: " +
      JSON.stringify(agent) +
      "\n" +
      (model ? "    model: " + JSON.stringify(model) + "\n" : "");
    const text =
      "version: 1\nvm:\n  providers: [" +
      vmProviders.join(", ") +
      "]\nagents:\n  implementer:\n" +
      profile(implementer) +
      "  reviewer:\n" +
      profile(reviewer);
    const parsed = parseRepositoryConfig(text);
    if (parsed.error) return { error: parsed.error };
    files.set(REPOSITORY_CONFIG_PATH, Buffer.from(text));
    patch += addition(REPOSITORY_CONFIG_PATH, text);
  }
  if (missing.checks) {
    const path = ".agents/closeout.yaml";
    if (!proposal.command?.length) return { error: "Enter the test command for this project." };
    const text =
      'specVersion: "0.1"\nitems:\n  - id: test\n    kind: command\n    gate: beforePR\n    exec: ' +
      JSON.stringify(proposal.command) +
      "\n    timeoutSeconds: 120\n";
    files.set(path, Buffer.from(text));
    const parsed = loadMemoryPolicy(files);
    if (!parsed.ok || parsed.absent) return { error: "Paws could not validate that test command." };
    patch += addition(path, text);
  }
  return { patch };
}
