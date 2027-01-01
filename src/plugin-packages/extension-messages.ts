/* Why: The plugin's process loads this file too, so it imports nothing. */

type Path = readonly string[];
type Fn = (...args: unknown[]) => unknown;

type Carried = { headers: [string, string][]; body: Uint8Array<ArrayBuffer> | null };
/* Invariant: What a message can't hold as plain data stands beside it, with its place in the value. */
export type Held = Readonly<{ at: Path }> &
  Readonly<
    | { kind: "file"; bytes: Uint8Array<ArrayBuffer>; type: string }
    | ({ kind: "request"; url: string; method: string } & Carried)
    | ({ kind: "response"; status: number } & Carried)
    | { kind: "function" | "clock" | "signal" }
    /* Why: The other side knows its own object by one of the functions in it. */
    | { kind: "given"; by: string }
  >;
export type Packed = Readonly<{ value: unknown; held: readonly Held[] }>;
export type Failure = Readonly<{ name: string; message: string }>;

export type ToPlugin =
  | Readonly<{ kind: "load"; code: Uint8Array; apiVersion: number }>
  | Readonly<{ kind: "call"; call: number; target: string; args: Packed }>
  | Readonly<{ kind: "abort"; call: number }>
  | Readonly<{ kind: "answer"; ask: number; value: Packed }>
  | Readonly<{ kind: "refusal"; ask: number; error: Failure }>
  | Readonly<{ kind: "ping" }>;
export type FromPlugin =
  /* Why: Only the general kind runs here, and only without parts for workflows. Of any other plugin, Paws learns no more than its kind. */
  | Readonly<{ kind: "loaded"; of: string; plugin: Packed | null }>
  | Readonly<{ kind: "failed"; why: "no_function" | "settings" | "error"; error: Failure }>
  | Readonly<{ kind: "ask"; call: number; ask: number; target: string; args: Packed }>
  | Readonly<{ kind: "done"; call: number; value: Packed }>
  | Readonly<{ kind: "threw"; call: number; error: Failure }>
  | Readonly<{ kind: "pong"; memory: number }>;

const WHOLE = [Date, Map, Set, RegExp, Error, ArrayBuffer] as const;

/* Invariant: A function is called by its place in the value that brought it. */
export const nameOf = (at: Path) => at.join("\0");

type Hold = {
  function?(name: string, fn: Fn, owner: object): void;
  signal?(signal: AbortSignal): void;
  /* Invariant: For an object that came from the other side with a function in it. It goes back as the very same object. */
  given?(value: object): string | undefined;
};

const carried = async (from: Request | Response): Promise<Carried> => ({
  headers: [...from.headers],
  body: from.body === null ? null : new Uint8Array(await from.arrayBuffer()),
});

/* Invariant: Copies the value before it waits for the first file, so a later change by the sender isn't sent. */
export async function pack(value: unknown, hold?: Hold): Promise<Packed> {
  const held: (Held | Promise<Held>)[] = [];
  const copy = (from: unknown, at: Path, owner: object): unknown => {
    const refuse = (what: string): never => {
      throw new TypeError(`Only data and files can be sent, not ${what} (${at.join(".")}).`);
    };
    if (typeof from === "function") {
      if (!hold?.function) return refuse("a function");
      // Why: The time is the same in both processes, and asking for it would make it wait.
      if (from !== Date.now) hold.function(nameOf(at), from as Fn, owner);
      held.push({ at, kind: from === Date.now ? "clock" : "function" });
      return null;
    }
    if (typeof from === "symbol") return refuse("a symbol");
    if (typeof from !== "object" || from === null) return from;
    if (from instanceof AbortSignal) {
      if (!hold?.signal) return refuse("a signal");
      hold.signal(from);
      held.push({ at, kind: "signal" });
      return null;
    }
    const by = hold?.given?.(from);
    if (by !== undefined) {
      held.push({ at, kind: "given", by });
      return null;
    }
    if (from instanceof Blob) {
      held.push(
        from.bytes().then((bytes) => ({ at, kind: "file" as const, bytes, type: from.type })),
      );
      return null;
    }
    if (from instanceof Request) {
      if (!hold?.signal) return refuse("a request");
      hold.signal(from.signal);
      const { url, method } = from;
      held.push(carried(from).then((rest) => ({ at, kind: "request", url, method, ...rest })));
      return null;
    }
    if (from instanceof Response) {
      const { status } = from;
      held.push(carried(from).then((rest) => ({ at, kind: "response", status, ...rest })));
      return null;
    }
    if (Array.isArray(from)) return from.map((entry, i) => copy(entry, [...at, String(i)], from));
    // Why: A date, a map or bytes arrive as they are.
    if (WHOLE.some((kind) => from instanceof kind) || ArrayBuffer.isView(from)) return from;
    return Object.fromEntries(
      Object.entries(from).map(([key, entry]) => [key, copy(entry, [...at, key], from)]),
    );
  };
  const copied = copy(value, [], {});
  return { value: copied, held: await Promise.all(held) };
}

export function unpack(
  { value, held }: Packed,
  make: {
    function?: (name: string, owner: object) => Fn;
    signal?: () => AbortSignal;
    given?: (by: string) => unknown;
  } = {},
): unknown {
  const root: Record<string, unknown> = { value };
  for (const entry of held) {
    const path = ["value", ...entry.at];
    const last = path.pop()!;
    const parent = path.reduce((from, key) => from[key] as Record<string, unknown>, root);
    if (entry.kind === "file") parent[last] = new Blob([entry.bytes], { type: entry.type });
    else if (entry.kind === "request") {
      const { url, method, headers, body } = entry;
      parent[last] = new Request(url, { method, headers, body, signal: make.signal?.() ?? null });
    } else if (entry.kind === "response")
      parent[last] = new Response(entry.body, { status: entry.status, headers: entry.headers });
    else if (entry.kind === "clock") parent[last] = Date.now;
    else if (entry.kind === "signal") parent[last] = make.signal?.();
    else if (entry.kind === "given") parent[last] = make.given?.(entry.by);
    else parent[last] = make.function?.(nameOf(entry.at), parent);
  }
  return root.value;
}

export const failureOf = (error: unknown): Failure =>
  error instanceof Error
    ? { name: String(error.name), message: String(error.message) }
    : { name: "Error", message: String(error) };

export const errorOf = ({ name, message }: Failure) => Object.assign(new Error(message), { name });
