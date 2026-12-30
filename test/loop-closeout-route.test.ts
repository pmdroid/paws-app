import { expect, test } from "bun:test";
import {
  closeoutRouteFor,
  commandRoute,
  type RouteSnapshot,
  reviewsEveryChange,
} from "../src/loop/closeout-route";

const route = {
  name: "docs",
  preset: "small",
  paths: ["docs/**"],
  maxFiles: 3,
  maxLines: 80,
  checks: "light",
};
const routed: RouteSnapshot = {
  checksRoute: route,
  repositoryConfig: { merge: { highRiskPaths: ["infra/**"] } },
};

test("a route with a profile is sent with the repository's globs", () => {
  const sent = closeoutRouteFor(routed);
  expect(sent).toEqual({
    name: "docs",
    profile: "light",
    paths: ["docs/**"],
    maxFiles: 3,
    maxLines: 80,
    highRiskGlobs: ["infra/**"],
  });
  expect(commandRoute(sent)).toEqual({ closeoutRoute: sent! });
  expect(closeoutRouteFor({ ...routed, repositoryConfig: {} })?.highRiskGlobs).toEqual([]);
});

test.each([
  ["no snapshot", null],
  ["work that no rule matched", { repositoryConfig: {} }],
  ["a rule without checks", { checksRoute: { ...route, checks: undefined } }],
] as const)("%s sends no route", (_, snapshot) => {
  expect(closeoutRouteFor(snapshot)).toBeUndefined();
  expect(commandRoute(closeoutRouteFor(snapshot))).toEqual({});
});

test.each([
  [{}, true],
  [{ paths: ["src/**"] }, false],
  [{ minChangedLines: 100 }, false],
  [{ profiles: ["strict"] }, false],
  [{ profiles: ["light"], paths: ["src/**"], minChangedLines: 100 }, true],
])("the reviewer is needed before the work starts for %o: %s", (check, needed) => {
  const docs = {
    name: "docs",
    profile: "light",
    paths: ["docs/**"],
    maxFiles: 1,
    maxLines: 1,
    highRiskGlobs: [],
  };
  expect(reviewsEveryChange(check, docs)).toBe(needed);
});
