import { connectionReadsSteps, type Db } from "../db";
// Retiring Connections does not make previously restricted material publishable.
export async function readsPublishable(input: {
  store: Db;
  itemId: string;
  runIds: readonly string[];
}): Promise<boolean> {
  return (
    (await input.store.run((q) => connectionReadsSteps(q, input.itemId, input.runIds))).length === 0
  );
}
