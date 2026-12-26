import type { AgentFileSession } from "../../../src/plugins/api";

const rollout =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;
export const codexSession: AgentFileSession = {
  kind: "files",
  validId: (id) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id),
  find(list, { sessionId }) {
    function newest(dir: string, depth: number): string | null {
      for (const name of [...list(dir)].sort().reverse()) {
        if (depth === 3) {
          if (rollout.exec(name)?.[1] === sessionId) return dir + "/" + name;
        } else if ((depth === 0 ? /^\d{4}\/$/ : /^\d{2}\/$/).test(name)) {
          const found = newest(dir + "/" + name.slice(0, -1), depth + 1);
          if (found) return found;
        }
      }
      return null;
    }
    const path = newest(".codex/sessions", 0);
    return path ? [path] : null;
  },
  accepts(path, { sessionId }) {
    return (
      /^\.codex\/sessions\/\d{4}\/\d{2}\/\d{2}\/[^/]+$/.test(path) &&
      rollout.exec(path.split("/").at(-1)!)?.[1] === sessionId
    );
  },
};
