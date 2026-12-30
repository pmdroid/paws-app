import type { Db } from "../db";
import type { Collection, DataPart } from "../plugins";
import type { Owner, Place } from "./own";

export function dataPart(
  _store: Db,
  _owner: Owner,
  _place: Place,
  _collections: readonly Collection[],
): DataPart {
  throw new Error("Plugins can't keep data yet.");
}
