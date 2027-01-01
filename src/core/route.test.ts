import { expect, test } from "bun:test";
import { routeFits } from "./route";

const route = { paths: ["**/*.yaml", "terraform/**/*.tfvars"], maxFiles: 3, maxLines: 40 };

test("a small change inside the route's paths fits", () => {
  expect(
    routeFits(route, { paths: ["deploy/app.yaml", "terraform/prod/main.tfvars"], lines: 40 }, []),
  ).toEqual({ fits: true });
});

test("a change with too many files does not fit", () => {
  const paths = ["a.yaml", "b.yaml", "c.yaml", "d.yaml"];
  expect(routeFits(route, { paths, lines: 4 }, [])).toEqual({
    fits: false,
    reason: "4 files, over max_files 3.",
  });
});

test("a change with too many lines does not fit", () => {
  expect(routeFits(route, { paths: ["a.yaml"], lines: 41 }, [])).toEqual({
    fits: false,
    reason: "41 lines, over max_lines 40.",
  });
});

test("a path outside the route does not fit", () => {
  expect(routeFits(route, { paths: ["a.yaml", "src/index.ts"], lines: 2 }, [])).toEqual({
    fits: false,
    reason: "src/index.ts is outside the route's paths.",
  });
});

test("a path under .agents/ does not fit even when the route covers it", () => {
  const deep = { ...route, paths: ["**"] };
  const nested = { paths: ["apps/web/.agents/checks.yaml"], lines: 2 };
  expect(routeFits(deep, nested, [])).toEqual({
    fits: false,
    reason: "apps/web/.agents/checks.yaml is a high-risk path.",
  });
  expect(routeFits(route, { paths: [".agents/paws.yaml"], lines: 2 }, [])).toEqual({
    fits: false,
    reason: ".agents/paws.yaml is a high-risk path.",
  });
});

test("a path matched by a passed high-risk glob does not fit", () => {
  expect(
    routeFits(route, { paths: ["infra/secrets.yaml"], lines: 2 }, ["infra/secrets.*"]),
  ).toEqual({ fits: false, reason: "infra/secrets.yaml is a high-risk path." });
});

test("a change without files does not fit", () => {
  expect(routeFits(route, { paths: [], lines: 0 }, [])).toEqual({
    fits: false,
    reason: "The change has no files.",
  });
});

test("a path that names a glob does not fit", () => {
  expect(routeFits(route, { paths: ["deploy/*.yaml"], lines: 1 }, [])).toEqual({
    fits: false,
    reason: "deploy/*.yaml names a glob, not a file.",
  });
});
