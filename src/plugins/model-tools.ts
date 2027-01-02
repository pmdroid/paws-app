const objectsIn = (value: unknown) =>
  (Array.isArray(value) ? value : []).filter(
    (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
  );

/* Security: Every tool type that a request offers. A tool can be a group with its own `tools`,
 * and an item of a Responses `input` can add more of them. No recursion, so nesting overflows no stack.
 */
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
