import type { LanguageRunner } from "../../../src/plugins/api";
import { language } from "./descriptor";
import { runners } from "./runners";

export const runner: LanguageRunner = {
  language,
  tools(root) {
    const marker =
      language.manifests.find((file) => root.has(file)) ?? "JavaScript/TypeScript source";
    const text = root.read("package.json");
    let pkg: { packageManager?: unknown; engines?: Record<string, unknown> } = {};
    if (text) {
      try {
        pkg = JSON.parse(text) ?? {};
      } catch {
        // Why: A broken manifest can still inherit a workspace lockfile.
        pkg = {};
      }
    }
    const tool = (name: string, fallback: string) => {
      const range = pkg.engines?.[name];
      return {
        name,
        binary: name,
        version: typeof range === "string" ? (lowestSatisfying(range) ?? fallback) : fallback,
        marker,
      };
    };
    const bun =
      root.inherited("bun.lock") ||
      root.inherited("bun.lockb") ||
      typeof pkg.engines?.bun === "string" ||
      (typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("bun@"));
    return [
      ...(bun ? [tool("bun", "latest")] : []),
      ...(!bun || typeof pkg.engines?.node === "string" ? [tool("node", "lts")] : []),
    ];
  },
  selectors(services) {
    const { JAVASCRIPT, javascriptRunnerError } = runners(services);
    return Object.fromEntries(
      language.selectors.map(({ id }) => [
        id,
        {
          adapter: JAVASCRIPT[id].adapter,
          validate: (exec: readonly string[]) => javascriptRunnerError(id, exec),
        },
      ]),
    );
  },
};
function lowestSatisfying(range: string): string | undefined {
  const candidates = new Set<string>();
  for (const match of range.matchAll(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/g)) {
    const major = Number(match[1]);
    const minor = Number(match[2] ?? 0);
    const patch = Number(match[3] ?? 0);
    candidates.add(`${major}.${minor}.${patch}`);
    candidates.add(`${major}.${minor}.${patch + 1}`);
    candidates.add(`${major}.${minor + 1}.0`);
    candidates.add(`${major + 1}.0.0`);
  }
  return [...candidates]
    .sort((left, right) => Bun.semver.order(left, right))
    .find((version) => Bun.semver.satisfies(version, range));
}
