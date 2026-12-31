export type CallMarks = Readonly<{
  register(name: string): number;
  /* Invariant: Returns the call that ran before, for `leave`. Null while another call of the same plugin runs. */
  enter(call: number): number | null;
  leave(before: number | null): void;
  began(): void;
  ended(): void;
}>;

const MAX_DEPTH = 6;
/* Why: What a call returns is mostly data. Only handles near the top have functions, so long lists aren't searched. */
const RESULT_DEPTH = 3;
const MAX_ENTRIES = 100;
type Holder = Record<PropertyKey, unknown>;

const isPlain = (value: object) => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null || Array.isArray(value);
};

/* Why: The plugin keeps its own object, because its code may compare it or hold values in it. Only its functions are replaced, also those in plain objects inside and in what a call returns. Objects of other classes inside, such as a settings schema, stay as they are. */
export function watchCalls<T extends object>(plugin: T, marks: CallMarks): T {
  const done = new WeakSet<object>();
  const functions = new WeakMap<object, object>();

  function watchedFunction(run: Function, call: number): Function {
    const found = functions.get(run);
    if (found) return found as Function;
    const during = (work: () => unknown): unknown => {
      const before = marks.enter(call);
      let result: unknown;
      try {
        result = work();
      } finally {
        marks.leave(before);
      }
      if (!(result instanceof Promise)) return watched(result, () => call, RESULT_DEPTH);
      marks.began();
      const settled = result.then(
        (value: unknown) => {
          marks.ended();
          return watched(value, () => call, RESULT_DEPTH);
        },
        (error: unknown) => {
          marks.ended();
          throw error;
        },
      );
      if (result.constructor === Promise) return settled;
      settled.catch(() => undefined);
      return result;
    };
    const proxy = new Proxy(run, {
      apply: (target, self, args) => during(() => Reflect.apply(target, self, args)),
      construct: (target, args, created) =>
        during(() => Reflect.construct(target, args, created)) as object,
    });
    functions.set(run, proxy);
    functions.set(proxy, proxy);
    return proxy;
  }

  function watched(value: unknown, callOf: (path: string) => number, depth: number, path = "") {
    if (typeof value === "function") return watchedFunction(value, callOf(path));
    if (typeof value !== "object" || value === null || depth > MAX_DEPTH) return value;
    if (done.has(value) || (depth > 0 && !isPlain(value))) return value;
    done.add(value);
    const changed: Holder = {};
    for (const key of keysOf(value)) {
      const held = Object.getOwnPropertyDescriptor(value, key);
      // Why: Reading a getter runs the plugin's code, and it may answer differently each time.
      const inherited = held ? undefined : inheritedFunction(value, key);
      const current: unknown = held ? held.value : inherited;
      if (current === undefined) continue;
      const name = Array.isArray(value) ? path : path ? `${path}.${key}` : key;
      const next = watched(current, callOf, depth + 1, name);
      if (next === current) continue;
      const { writable = true, enumerable = false, configurable = true } = held ?? {};
      const placed = { value: next, writable, enumerable, configurable };
      if (!Reflect.defineProperty(value, key, placed)) changed[key] = next;
    }
    if (!isPlain(value) || Object.keys(changed).length === 0) return value;
    // Why: Nothing can be replaced in a frozen object. Its values never change, so a copy does the same.
    const copy = Array.isArray(value)
      ? value.map((entry: unknown, index) => changed[index] ?? entry)
      : { ...value, ...changed };
    done.add(copy);
    return Object.freeze(copy);
  }

  const registered = new Map<string, number>();
  const callOf = (path: string) => {
    const call = registered.get(path) ?? marks.register(path);
    registered.set(path, call);
    return call;
  };
  return watched(plugin, callOf, 0) as T;
}

function keysOf(value: object): string[] {
  const keys = new Set(Object.keys(value));
  if (isPlain(value)) return [...keys].slice(0, MAX_ENTRIES);
  for (
    let at: object | null = value;
    at && at !== Object.prototype;
    at = Object.getPrototypeOf(at) as object | null
  )
    for (const key of Object.getOwnPropertyNames(at)) if (key !== "constructor") keys.add(key);
  return [...keys];
}

function inheritedFunction(value: object, key: string): unknown {
  for (
    let at = Object.getPrototypeOf(value) as Holder | null;
    at;
    at = Object.getPrototypeOf(at) as Holder | null
  ) {
    const held = Object.getOwnPropertyDescriptor(at, key);
    if (held) return typeof held.value === "function" ? held.value : undefined;
  }
  return undefined;
}
