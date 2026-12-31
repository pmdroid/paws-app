/* Why: The rules for files from the configuration repository. No disk, no database and no code host, so every case can be tested. */
export type Read = Readonly<{ path: string; object: string; text: string }>;
export type Taken = Readonly<{
  id: string;
  /* Invariant: Null for a file that lies directly in the folder. It counts for every repository of the workspace. */
  team: string | null;
  /* Invariant: The newest version that was right. Null if there never was one. */
  good: Readonly<{ value: Value; version: string }> | null;
  /* Invariant: What is wrong with the version that the repository has now. */
  problem: string | null;
}>;
type Value = Readonly<Record<string, unknown>>;
/* Security: Only an admin saves teams, in Paws. A file can't change them. */
export type Team = Readonly<{ people: readonly string[]; repositories: readonly string[] }>;

const PATH = /^\.paws\/([a-z]+)\/(?:([a-z0-9][a-z0-9-]{0,29})\/)?([a-z0-9][a-z0-9-]{0,29})\.yaml$/;
const MARKER = /^(<{7}|={7}|>{7})( |$)/m;

/* Invariant: `check` parses the text and gives the value with its defaults, or throws with the line and the reason. */
export function takeFiles(
  folder: string,
  before: readonly Taken[],
  files: readonly Read[],
  check: (text: string, id: string) => Value,
): readonly Taken[] {
  return files.flatMap(({ path, object, text }): readonly Taken[] => {
    const [, kind, team = null, name = ""] = PATH.exec(path) ?? [];
    if (kind !== folder) return [];
    const id = team ? `${team}/${name}` : name;
    const good = before.find((one) => one.id === id)?.good ?? null;
    if (MARKER.test(text))
      return [{ id, team, good, problem: "It still holds the marks of a merge conflict." }];
    try {
      return [{ id, team, good: { value: check(text, id), version: object }, problem: null }];
    } catch (error) {
      return [{ id, team, good, problem: (error as Error).message }];
    }
  });
}

/* Why: Paws asks this each time, so a change to a team counts at once and without a new commit. */
export function findFile(
  folder: string,
  taken: readonly Taken[],
  teams: Readonly<Record<string, Team>>,
  id: string,
) {
  const none = (reason: string) => ({ kind: "none" as const, reason });
  const one = taken.find((file) => file.id === id);
  if (!one)
    return none(`There is no workflow ${id}. Its file would be .paws/${folder}/${id}.yaml.`);
  const team = one.team !== null && Object.hasOwn(teams, one.team) ? teams[one.team] : undefined;
  if (one.team !== null && !team) return none(`Paws has no team ${one.team}. An admin can add it.`);
  if (!one.good) return none(`The file of ${id} has never been right. ${one.problem}`);
  const { value, version } = one.good;
  const asked = (value.repositories ?? []) as readonly string[];
  const extra = team && asked.find((repository) => !team.repositories.includes(repository));
  if (extra) return none(`The team ${one.team} may not use ${extra}. An admin can allow it.`);
  return { kind: "file" as const, file: { id, team: one.team, value, version } };
}
