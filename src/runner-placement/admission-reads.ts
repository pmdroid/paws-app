import type { Q, Steps } from "../db";

export function admissionReads<T>() {
  const transactions = new WeakMap<Q, Map<string, T>>();
  return function* (q: Q, key: readonly unknown[], read: () => Steps<T>): Steps<T> {
    let values = transactions.get(q);
    if (!values) {
      values = new Map();
      transactions.set(q, values);
    }
    const id = JSON.stringify(key);
    if (!values.has(id)) values.set(id, yield* read());
    return values.get(id)!;
  };
}
