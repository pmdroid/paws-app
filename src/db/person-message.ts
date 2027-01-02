const DID = {
  sent: "sent a message",
  queued: "queued a message",
  fresh: "started fresh",
  more: "asked for more work",
} as const;

/* Invariant: Saved rows keep these words, so what a person did is written and read back only here. */
export const personMessageBody = (name: string, did: keyof typeof DID, text: string): string =>
  `${name} ${DID[did]}: ${text}`;

export function personMessageOf(body: string) {
  const found = (Object.keys(DID) as (keyof typeof DID)[])
    .map((did) => ({ did, mark: ` ${DID[did]}: ` }))
    .map((way) => ({ ...way, at: body.indexOf(way.mark) }))
    .filter(({ at }) => at > 0)
    .toSorted((a, b) => a.at - b.at)[0];
  if (!found) return null;
  const { at, did, mark } = found;
  return { name: body.slice(0, at), text: body.slice(at + mark.length), queued: did === "queued" };
}
