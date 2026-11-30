import type { Db, Q, Steps } from "../src/db";

function* counted<T>(steps: Steps<T>, seen: { queries: number }): Steps<T> {
  let next = steps.next();
  while (!next.done) {
    seen.queries += 1;
    let value: unknown;
    try {
      value = yield next.value;
    } catch (caught) {
      next = steps.throw(caught);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

export function countingStore(db: Db) {
  const seen = { runs: 0, queries: 0 };
  const wrap =
    <T>(body: (q: Q) => Steps<T>) =>
    (q: Q) =>
      counted(body(q), seen);
  const store = new Proxy(db, {
    get(target, key) {
      if (key === "run")
        return <T>(body: (q: Q) => Steps<T>) => {
          seen.runs += 1;
          return target.run(wrap(body));
        };
      if (key === "transaction")
        return <T>(body: (q: Q) => Steps<T>) => {
          seen.runs += 1;
          return target.transaction(wrap(body));
        };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const measure = async (action: (store: Db) => Promise<unknown>) => {
    const [runs, queries] = [seen.runs, seen.queries];
    await action(store);
    return { runs: seen.runs - runs, queries: seen.queries - queries };
  };
  return { store, measure };
}
