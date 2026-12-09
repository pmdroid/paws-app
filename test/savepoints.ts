import type { Db, Q, Steps } from "../src/db";

export function countSavepoints(db: Db): { store: Db; count: () => number } {
  let count = 0;
  const wrap = (q: Q): Q => ({
    orm: q.orm,
    t: q.t,
    instanceId: q.instanceId,
    all: (query) => q.all(query),
    one: (query) => q.one(query),
    exec: (query) => q.exec(query),
    transaction<T>(body: (inner: Q) => Steps<T>): Steps<T> {
      count += 1;
      return q.transaction((inner) => body(wrap(inner)));
    },
  });
  const store = new Proxy(db, {
    get(target, property) {
      if (property === "run" || property === "transaction")
        return (body: (q: Q) => Steps<unknown>) => target[property]((q) => body(wrap(q)));
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store, count: () => count };
}
