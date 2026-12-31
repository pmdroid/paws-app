import type { Db, Q } from "../src/db";

type How = Parameters<Db["transaction"]>[0];
/* Why: Only a write is a moment that a restart can tell apart from the one before it. */
const watched = (q: Q, wrote: () => void): Q =>
  new Proxy(q, {
    get(target, name) {
      if (name === "transaction")
        return (how: How) => target.transaction((inner) => how(watched(inner, wrote)));
      if (name !== "orm") return Reflect.get(target, name);
      return new Proxy(target.orm, {
        get(orm, call) {
          if (["insert", "update", "delete", "execute"].includes(String(call))) wrote();
          const found = Reflect.get(orm, call);
          return typeof found === "function" ? found.bind(orm) : found;
        },
      });
    },
  });

/* Why: A control plane that stops for good right after it saved something for the last time. */
export function dying(store: Db, saves: number) {
  let left = saves;
  const stop = Promise.withResolvers<"stopped">();
  const until = (name: "run" | "transaction") => async (how: How) => {
    if (left <= 0) {
      stop.resolve("stopped");
      return new Promise<never>(() => {});
    }
    let wrote = false;
    const came = await store[name]((q) => how(watched(q, () => void (wrote = true))));
    left -= Number(wrote);
    return came;
  };
  const calls = { run: until("run"), transaction: until("transaction") };
  const db = new Proxy(store, {
    get: (target, name) =>
      name in calls ? calls[name as keyof typeof calls] : Reflect.get(target, name),
  });
  return {
    db,
    stopNow: () => void (left = 0),
    orStopped: <T>(work: Promise<T>) => Promise.race([work, stop.promise]),
  };
}
