const objectsIn = (value: unknown) =>
  (Array.isArray(value) ? value : []).filter(
    (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
  );

/* Security: Also of tools in a group and in an item of a Responses `input`. No recursion, so no stack overflows. */
export function offeredToolTypes(body: Readonly<Record<string, unknown>>): ReadonlySet<string> {
  const types = new Set<string>();
  const open = [body, ...objectsIn(body.input)];
  for (let holder = open.pop(); holder; holder = open.pop())
    for (const tool of objectsIn(holder.tools)) {
      if (typeof tool.type === "string") types.add(tool.type);
      open.push(tool);
    }
  return types;
}
