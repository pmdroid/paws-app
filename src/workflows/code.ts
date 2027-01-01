import type { GitReader } from "../closeout-spec";

/* Why: For the background helper. It reads the workflow's repositories at one commit each, and runs nothing. */
const MOST_NAMES = 200;
const MOST_LINES = 200;
const MOST_SEARCHED = 300;
const MOST_HITS = 40;
const MOST_LINE = 300;

type Args = Record<string, unknown>;
type Answer = { text: string; isError?: boolean };
const failed = (text: string): Answer => ({ text, isError: true });

const input = (properties: Record<string, string>, required: string[]) => ({
  type: "object",
  properties: Object.fromEntries(
    Object.entries(properties).map(([name, description]) => [
      name,
      { type: name === "from" ? "integer" : "string", description },
    ]),
  ),
  required,
  additionalProperties: false,
});
const REPOSITORY = "One of the repositories, as owner/name";
export const CODE_TOOLS = [
  {
    name: "list_files",
    description: `Lists up to ${MOST_NAMES} paths of a repository.`,
    inputSchema: input({ repository: REPOSITORY, contains: "Only paths with this text in them" }, [
      "repository",
    ]),
  },
  {
    name: "read_file",
    description: `Reads ${MOST_LINES} lines of one file.`,
    inputSchema: input(
      {
        repository: REPOSITORY,
        path: "The path of the file",
        from: "The first line, 1 if left out",
      },
      ["repository", "path"],
    ),
  },
  {
    name: "search_code",
    description: `Finds lines with exactly this text in the files of one folder. It reads up to ${MOST_SEARCHED} files.`,
    inputSchema: input(
      {
        repository: REPOSITORY,
        text: "The text to find",
        folder: "The folder, such as src/checkout",
      },
      ["repository", "text"],
    ),
  },
];

async function filled<T extends { ok: boolean }>(
  reader: GitReader,
  repo: string,
  read: () => Promise<T>,
): Promise<T | null> {
  for (;;) {
    const came = await read();
    if (came.ok) return came;
    if ((await reader.fill?.(repo)) !== true) return null;
  }
}

export function codeTools(
  reader: GitReader,
  repositories: readonly string[],
  pathOf: (repository: string) => string,
) {
  const heads = new Map<string, Promise<string | null>>();
  const headOf = (repository: string) => {
    let head = heads.get(repository);
    if (!head) {
      head = reader
        .fetchOriginMain(pathOf(repository))
        .then((came) => (came.ok ? came.commit : null));
      heads.set(repository, head);
    }
    return head;
  };
  const text = (value: unknown) => (typeof value === "string" ? value : "");

  async function filesOf(repository: string) {
    const commit = await headOf(repository);
    const repo = pathOf(repository);
    if (!commit) return null;
    const listed = await filled(reader, repo, () => reader.listBlobs(repo, commit, ""));
    return listed?.ok ? listed.blobs.filter(({ mode }) => mode.startsWith("100")) : null;
  }
  async function linesOf(repo: string, object: string): Promise<string[] | null> {
    const came = await filled(reader, repo, () => reader.readBlob(repo, object));
    if (!came?.ok || came.bytes.includes(0)) return null;
    return Buffer.from(came.bytes).toString("utf8").split("\n");
  }

  return async function call(name: string, args: Args): Promise<Answer> {
    const repository = text(args.repository);
    /* Security: The helper names the repository, and it can be told to name any. */
    if (!repositories.includes(repository))
      return failed(`Choose one of: ${repositories.join(", ") || "there is none"}.`);
    const files = await filesOf(repository);
    if (!files) return failed("The repository can't be read now.");
    const repo = pathOf(repository);
    if (name === "list_files") {
      const found = files.filter(({ path }) => path.includes(text(args.contains)));
      const more = found.length > MOST_NAMES ? [`… and ${found.length - MOST_NAMES} more`] : [];
      return { text: [...found.slice(0, MOST_NAMES).map(({ path }) => path), ...more].join("\n") };
    }
    if (name === "read_file") {
      const file = files.find(({ path }) => path === text(args.path));
      const lines = file && (await linesOf(repo, file.object));
      if (!lines) return failed("There is no such text file.");
      const from = Math.max(1, typeof args.from === "number" ? Math.floor(args.from) : 1);
      const shown = lines.slice(from - 1, from - 1 + MOST_LINES);
      const rest = lines.length - (from - 1 + shown.length);
      const numbered = shown.map((line, at) => `${from + at}: ${line.slice(0, MOST_LINE)}`);
      return { text: [...numbered, ...(rest > 0 ? [`… ${rest} more lines`] : [])].join("\n") };
    }
    if (name !== "search_code") return failed("There is no such tool.");
    const wanted = text(args.text);
    if (wanted.length < 3) return failed("Search for at least three characters.");
    const folder = text(args.folder).replace(/\/+$/, "");
    const here = files.filter(({ path }) => !folder || path.startsWith(`${folder}/`));
    if (here.length > MOST_SEARCHED)
      return failed(`${here.length} files are too many to read. Name a smaller folder.`);
    /* Why: The first round only says what is needed, so all of it comes with one request. */
    await Promise.all(here.map(({ object }) => reader.readBlob(repo, object)));
    const hits: string[] = [];
    for (const { path, object } of here) {
      const lines = (await linesOf(repo, object)) ?? [];
      for (const [at, line] of lines.entries())
        if (line.includes(wanted))
          hits.push(`${path}:${at + 1}: ${line.trim().slice(0, MOST_LINE)}`);
      if (hits.length > MOST_HITS) break;
    }
    return { text: hits.slice(0, MOST_HITS).join("\n") || "Nothing found." };
  };
}
