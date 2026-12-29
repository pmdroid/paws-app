import { expect, test } from "bun:test";
import { openApiJson } from "../scripts/openapi";

test("openapi.json is current (regenerate with bun scripts/openapi.ts)", async () => {
  const committed = await Bun.file(new URL("../openapi.json", import.meta.url)).text();
  expect(committed).toBe(openApiJson());
});
