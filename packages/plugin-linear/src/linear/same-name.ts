/* Why: An installed copy of Linear has error classes of its own, so Paws tells them apart by name. */
export const sameName =
  <T extends Error>(name: string) =>
  (value: unknown): value is T =>
    value instanceof Error && value.name === name;
