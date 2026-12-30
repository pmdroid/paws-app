import type { LanguageDescriptor, LanguageMatch } from "./language-api";

const ignored = new Set([
  "node_modules",
  "bower_components",
  "vendor",
  "third_party",
  "third-party",
  "target",
  "build",
  "dist",
  "out",
  "coverage",
  "generated",
  "__generated__",
  "fixtures",
  "__fixtures__",
  "testdata",
  "__pycache__",
  "site-packages",
  "venv",
]);
const invalidPart = /[\\\p{Cc}]/u;
export function languagePath(path: string) {
  return (
    path.length <= 512 &&
    !invalidPart.test(path) &&
    (path === "" ||
      path.split("/").every((part) => !!part && !part.startsWith(".") && !ignored.has(part)))
  );
}

export function languageCatalog(languages: readonly LanguageDescriptor[]) {
  const byId = new Map<string, LanguageDescriptor>();
  const selectors = new Set<string>();
  const markers = new Map<string, string>();
  const extensions = new Map<string, string>();
  for (const entry of languages) {
    if (
      entry.api !== 1 ||
      byId.has(entry.id) ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(entry.id) ||
      !/^\d+\.\d+\.\d+$/.test(entry.version)
    )
      throw new Error("Unknown or repeated language " + entry.id);
    byId.set(entry.id, entry);
    for (const { id } of entry.selectors) {
      if (selectors.has(id)) throw new Error("Duplicate language selector " + id);
      selectors.add(id);
    }
    for (const [keys, table] of [
      [entry.manifests, markers],
      [entry.extensions, extensions],
    ] as const) {
      for (const key of keys) {
        if (!/^[a-zA-Z0-9._-]{1,100}$/.test(key) || table.has(key))
          throw new Error("Ambiguous language marker " + key);
        table.set(key, entry.id);
      }
    }
  }
  function scan(files: Iterable<string>) {
    const evidence = new Map<string, Set<string>>();
    function record(id: string, marker: string) {
      const found = evidence.get(id) ?? new Set<string>();
      found.add(marker);
      evidence.set(id, found);
    }
    const projects = new Map<string, Set<string>>();
    const sources = new Map<string, Set<string>>();
    function note(into: Map<string, Set<string>>, id: string, dir: string) {
      const roots = into.get(id) ?? new Set<string>();
      roots.add(dir);
      into.set(id, roots);
    }
    let count = 0;
    for (const path of files) {
      if (++count > 100_000) throw new Error("Language scan reached its file limit.");
      if (!path || !languagePath(path)) continue;
      const slash = path.lastIndexOf("/");
      const file = path.slice(slash + 1);
      const dir = slash === -1 ? "" : path.slice(0, slash);
      const language = markers.get(file);
      if (language) {
        note(projects, language, dir);
        record(language, file);
      }
      const end = file.lastIndexOf(".");
      const source = end < 0 ? undefined : extensions.get(file.slice(end));
      if (source && !/\.(?:min|generated|gen|d)\.[^.]+$/.test(file)) {
        note(sources, source, dir);
        record(source, "*" + file.slice(end));
      }
    }
    // Why: One source file in a tool or example folder should not introduce another project root under an existing manifest.
    for (const [id, dirs] of sources) {
      const known = projects.get(id);
      if (known?.has("")) continue;
      for (const dir of dirs) {
        let at = dir;
        while (at && !known?.has(at)) at = at.slice(0, Math.max(0, at.lastIndexOf("/")));
        if (!at) note(projects, id, dir.split("/")[0] ?? "");
      }
    }
    const matches: LanguageMatch[] = [...projects]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, roots]) => {
        if (roots.size > 128) throw new Error("Too many project roots for " + id);
        return { id, version: byId.get(id)!.version, roots: [...roots].sort() };
      });
    if (Buffer.byteLength(JSON.stringify(matches)) > 32 * 1024)
      throw new Error("Language roots exceed the runner job limit.");
    const seen = Object.fromEntries([...evidence].map(([id, values]) => [id, [...values].sort()]));
    return { matches, evidence: seen };
  }
  return { detect: (files: Iterable<string>) => scan(files).matches, scan, byId };
}
