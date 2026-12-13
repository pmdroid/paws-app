import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { routeName } from "../src/server/request-metrics";

const DIRECTORY = new URL("../src/server/request-routes/", import.meta.url).pathname;

async function areas(): Promise<{ file: string; routes: readonly string[] }[]> {
  const files = readdirSync(DIRECTORY)
    .filter((file) => file.endsWith(".ts"))
    .sort();
  return Promise.all(
    files.map(async (file) => {
      const module = (await import(`${DIRECTORY}${file}`)) as { routes: readonly string[] };
      return { file, routes: module.routes };
    }),
  );
}

test("each request-routes area file is sorted", async () => {
  for (const { file, routes } of await areas()) {
    expect({ file, routes: [...routes] }).toEqual({ file, routes: [...routes].sort() });
  }
});

test("request-routes area files hold no duplicate pattern", async () => {
  const seen = new Map<string, string>();
  const duplicates: string[] = [];
  for (const { file, routes } of await areas()) {
    for (const pattern of routes) {
      const first = seen.get(pattern);
      if (first !== undefined) duplicates.push(`${pattern} in ${first} and ${file}`);
      else seen.set(pattern, file);
    }
  }
  expect(duplicates).toEqual([]);
});

test("routeName names a path after every pattern in the area files", async () => {
  const unnamed: string[] = [];
  for (const { file, routes } of await areas()) {
    for (const pattern of routes) {
      const path = pattern.replace(/:[a-z]+/g, "zz9").replace(/\*$/, "zz9/zz9");
      if (routeName(path) !== pattern) unnamed.push(`${file}: ${pattern} -> ${routeName(path)}`);
    }
  }
  expect(unnamed).toEqual([]);
});
