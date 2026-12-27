/* Why: An installed package carries its own copy of the Paws code it uses. Both copies find one value here, so what one sets the other sees. */
export function sharedWithPlugins<T>(name: string, create: () => T): T {
  const values = globalThis as unknown as Record<symbol, T | undefined>;
  return (values[Symbol.for(`paws.${name}`)] ??= create());
}

/* Why: For the same reason each side has its own error classes. A class with this as its Symbol.hasInstance also counts the instances of the other copy, and those of its subclasses there. */
export function sharedInstance(sharedName: string) {
  const isInstance = function (this: Function, value: unknown): boolean {
    // Invariant: A subclass inherits this check, but without one of its own it counts only its own instances.
    if (!Object.hasOwn(this, Symbol.hasInstance))
      return Function.prototype[Symbol.hasInstance].call(this, value);
    let prototype: object | null = value instanceof Error ? Object.getPrototypeOf(value) : null;
    for (; prototype; prototype = Object.getPrototypeOf(prototype))
      if (sharedNameOf(prototype.constructor) === sharedName) return true;
    return false;
  };
  return Object.assign(isInstance, { sharedName });
}

function sharedNameOf(type: unknown): string | undefined {
  if (typeof type !== "function") return undefined;
  const check = Object.getOwnPropertyDescriptor(type, Symbol.hasInstance)?.value;
  return (check as { sharedName?: string } | undefined)?.sharedName;
}
