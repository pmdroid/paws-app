import { trustedFirstFileAt, trustedKnownMain } from "../closeout-spec";

const PATHS = [
  ".github/pull_request_template.md",
  "pull_request_template.md",
  "docs/pull_request_template.md",
];
const MAX_BYTES = 8 * 1024;
const INSTRUCTION =
  "Write the `open_pull_request` body in this repository's template. Keep its headings and checklist items in order, fill every section, and remove the template's HTML comments.";

export async function withPullRequestTemplate(
  prompt: string,
  mirror: string,
  main: string | null,
  journal: (line: string) => void,
): Promise<string> {
  const base = main === null ? await trustedKnownMain(mirror) : { ok: true as const, commit: main };
  if (!base.ok) return prompt;
  const template = await trustedFirstFileAt(mirror, base.commit, PATHS, MAX_BYTES);
  if (!template.ok) {
    journal(`pull request template skipped: ${template.message}`);
    return prompt;
  }
  if (template.bytes === null) return prompt;
  return `${prompt}\n\n## Pull request description\n\n${INSTRUCTION}\n\n${new TextDecoder().decode(template.bytes)}`;
}
