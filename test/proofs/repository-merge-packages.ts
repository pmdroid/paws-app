import { agentsYaml } from "../fixture-agents";
import { join } from "node:path";
import { parseRepositoryConfig } from "../../src/repository-config";
import mainMoved from "./main-moved";
import type { Proof } from "./harness";

const PACKAGE_FILE = "apps/widgets/count.txt";

export default {
  ...mainMoved,
  covers: ["src/loop/orchestrator.ts", "src/merge/advance.ts"],
  summary: "Under overlap, different files in the same paws.yaml package cause a rebase.",
  config: '[merge]\nmain_moved = "overlap"\n',
  files: { "apps/widgets/README.md": "# Widgets\n" },
  readRepositoryConfig: async () =>
    parseRepositoryConfig(`${agentsYaml()}merge:\n  packages: ['apps/*']\n`),
  agent: (input) =>
    input.purpose === "implement"
      ? [
          { type: "fs_write", path: join(input.worktree, PACKAGE_FILE), content: "12\n" },
          { type: "terminal", command: "git", args: ["add", PACKAGE_FILE], cwd: input.worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-qm", "Count widgets"],
            cwd: input.worktree,
          },
        ]
      : [],
  async run(proof) {
    await proof.start();
    const queued = await proof.waitFor(
      "the accepted pull request waits on CI",
      async () =>
        (await proof.itemState()) === "merge_queue" &&
        proof.github.calls.some((call) => call.path === "/graphql"),
    );
    if (!queued) {
      proof.expect("The candidate reached the merge queue", false, await proof.itemState());
      return;
    }
    const accepted = /\*\*Closeout: accepted\*\* at `(\w+)`/.exec(
      proof.github.opened[0]?.body ?? "",
    )?.[1];
    await proof.pushToMain("apps/widgets/README.md", "# Shelves\n", "Document shelves");
    proof.github.ci.pending = false;
    const merged = await proof.waitFor(
      "the item merges",
      async () => (await proof.itemState()) === "merged",
      120_000,
    );
    const heads = [...proof.github.merged.values()];
    proof.expect(
      "The package overlap forces Paws to merge a rebased head",
      merged && accepted !== undefined && heads.length === 1 && heads[0] !== accepted,
      { accepted, heads },
    );
  },
} satisfies Proof;
