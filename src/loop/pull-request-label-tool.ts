import type { HostTools } from "./linear-tools";

export const NO_PULL_REQUEST_YET = "No pull request yet; pass labels to open_pull_request.";

export type PullRequestLabelChange = { added: string[]; removed: string[]; missing: string[] };

export type PullRequestLabelToolInput = {
  pullNumber: () => Promise<number | null>;
  change: (
    pullNumber: number,
    labels: { add: string[]; remove: string[] },
  ) => Promise<PullRequestLabelChange>;
  thought: (pullNumber: number, line: string) => Promise<void>;
};

const names = (description: string) => ({
  type: "array",
  maxItems: 10,
  items: { type: "string", minLength: 1, maxLength: 50 },
  description,
});

const DEFINITION = {
  name: "label_pull_request",
  description:
    "Add or remove labels on this task's own pull request now. Paws never creates labels: names missing from the repository are reported and skipped. Before the pull request exists, pass labels to open_pull_request instead.",
  inputSchema: {
    type: "object",
    properties: {
      add: names("Label names to add, at most 10."),
      remove: names("Label names to remove, at most 10."),
    },
    additionalProperties: false,
  },
};

function labelList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 10 ||
    value.some((name) => typeof name !== "string" || !name.trim() || name.length > 50)
  )
    throw new Error(`${field} takes at most 10 label names of 1 to 50 characters.`);
  return [...new Set(value.map((name: string) => name.trim()))];
}

export function pullRequestLabelTools(input: PullRequestLabelToolInput): HostTools {
  return {
    definitions: [DEFINITION],
    async call(name, args) {
      if (name !== DEFINITION.name) return { text: `Unknown tool ${name}.`, isError: true };
      let add: string[];
      let remove: string[];
      try {
        add = labelList(args["add"], "add");
        remove = labelList(args["remove"], "remove");
      } catch (error) {
        return { text: (error as Error).message, isError: true };
      }
      if (!add.length && !remove.length)
        return { text: "Pass at least one label in add or remove.", isError: true };
      const pullNumber = await input.pullNumber();
      if (pullNumber === null) return { text: NO_PULL_REQUEST_YET };
      const result = await input.change(pullNumber, { add, remove }).catch((error: unknown) => ({
        error: error instanceof Error ? error.message : String(error),
      }));
      if ("error" in result)
        return { text: `Couldn't change labels on #${pullNumber}: ${result.error}`, isError: true };
      const changes = [
        ...result.added.map((label) => `+${label}`),
        ...result.removed.map((label) => `-${label}`),
      ];
      if (changes.length)
        await input.thought(pullNumber, `Labels on #${pullNumber}: ${changes.join(", ")}`);
      return { text: JSON.stringify({ pullRequest: pullNumber, ...result }) };
    },
  };
}
