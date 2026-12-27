import type { AgentFileSession } from "../../../src/plugins/api";

function matches(project: string, cwd: string) {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return name.length <= 200 ? name === project : project.startsWith(name.slice(0, 200) + "-");
}

export const claudeSession: AgentFileSession = {
  kind: "files",
  validId: (id) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id),
  find(list, { sessionId, cwd }) {
    const root = ".claude/projects";
    for (const folder of list(root)) {
      if (!folder.endsWith("/") || !matches(folder.slice(0, -1), cwd)) continue;
      const base = root + "/" + folder.slice(0, -1);
      const main = sessionId + ".jsonl";
      if (!list(base).includes(main)) continue;
      const files = [base + "/" + main];
      function walk(dir: string) {
        for (const name of list(dir)) {
          if (name.endsWith("/")) walk(dir + "/" + name.slice(0, -1));
          else files.push(dir + "/" + name);
        }
      }
      walk(base + "/" + sessionId);
      return files;
    }
    return null;
  },
  accepts(path, { sessionId, cwd }) {
    const [home, projects, project, file, ...rest] = path.split("/");
    return (
      home === ".claude" &&
      projects === "projects" &&
      !!project &&
      matches(project, cwd) &&
      (rest.length ? file === sessionId : file === sessionId + ".jsonl")
    );
  },
};
