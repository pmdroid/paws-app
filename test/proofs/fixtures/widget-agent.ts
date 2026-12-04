import { join } from "node:path";
import type { Proof } from "../harness";

export const widgetAgent: Proof["agent"] = (input) =>
  input.purpose === "implement"
    ? [
        { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
        { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: input.worktree },
        {
          type: "terminal",
          command: "git",
          args: ["commit", "-q", "-m", "Count widgets per shelf"],
          cwd: input.worktree,
        },
      ]
    : [];
