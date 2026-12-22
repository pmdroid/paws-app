// Base UI chooses its layout effect once, when it is first imported: a no-op where there is no
// document. Import it with one, so a test file that renders markup without a DOM can't turn the
// effects off for the files that share its process.
const base = Bun.resolveSync("@base-ui/react/dialog", import.meta.dir);
Reflect.set(globalThis, "document", {});
await import(Bun.resolveSync("@base-ui/utils/useIsoLayoutEffect", base));
Reflect.deleteProperty(globalThis, "document");
