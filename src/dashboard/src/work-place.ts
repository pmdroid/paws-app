import { placeOf, type Said, type Where } from "../../core";

export type { Where };

/* Invariant: What a page knows of where the work is. */
export type StatusPlace = Said &
  Readonly<{ turnWaits?: true | undefined; interrupted?: true | undefined }>;

/* Invariant: Never for work that Paws doesn't know, like a follow-up that nobody started. */
export function isAt(
  work: Partial<StatusPlace> | null | undefined,
  ...places: readonly Where[]
): boolean {
  if (!work?.state) return false;
  return places.includes(placeOf({ reason: null, step: null, ...work, state: work.state }));
}
