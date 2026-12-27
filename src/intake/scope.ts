

export function issueDropped(stateType: string | null | undefined): boolean {
  return stateType === "canceled" || stateType === "duplicate";
}
