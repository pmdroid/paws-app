import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setupLinkMain } from "../src/index";
import { tempHome } from "./helpers";

test("paws setup-link reports a finished setup", async () => {
  const home = tempHome();
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "secrets", "linear-webhook"), "legacy-plain", { mode: 0o600 });
  const printed: string[] = [];
  expect(await setupLinkMain([], { PAWS_HOME: home }, (text) => printed.push(text))).toBe(0);
  expect(printed).toEqual(["Setup is complete."]);
  expect(readFileSync(join(home, "secrets", "linear-webhook"), "utf8")).toBe("legacy-plain");
});
