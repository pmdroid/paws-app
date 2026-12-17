import { expect, test } from "bun:test";
import { closeoutRouteFor, commandRoute, type RouteSnapshot } from "../src/loop/closeout-route";

const route = {
  name: "docs",
  preset: "small",
  paths: ["docs/**"],
  maxFiles: 3,
  maxLines: 80,
  review: "security" as const,
};
const routed: RouteSnapshot = {
  sources: { implementer: "route" },
  route,
  repositoryConfig: { merge: { highRiskPaths: ["infra/**"] } },
};

test("a matched security route that chose the implementer is sent with the repository's globs", () => {
  const sent = closeoutRouteFor(routed);
  expect(sent).toEqual({
    name: "docs",
    review: "security",
    paths: ["docs/**"],
    maxFiles: 3,
    maxLines: 80,
    highRiskGlobs: ["infra/**"],
  });
  expect(commandRoute(sent)).toEqual({
    closeoutRoute: {
      name: "docs",
      paths: ["docs/**"],
      maxFiles: 3,
      maxLines: 80,
      highRiskGlobs: ["infra/**"],
    },
  });
  expect(closeoutRouteFor({ ...routed, repositoryConfig: {} })?.highRiskGlobs).toEqual([]);
});

test.each([
  ["no snapshot", null],
  ["no route", { sources: { implementer: "route" } }],
  ["an unmatched route", { sources: { implementer: "route" }, route: { none: "no rule" } }],
  ["a full route", { ...routed, route: { ...route, review: "full" as const } }],
  ["a none route", { ...routed, route: { ...route, review: "none" as const } }],
  ["a route the implementer did not come from", { ...routed, sources: { implementer: "label" } }],
  ["a scope-exceeded route", { ...routed, routeDisabled: "scope_exceeded" }],
  ["an escalated route", { ...routed, routeDisabled: "escalated" }],
] as const)("%s sends no route", (_, snapshot) => {
  expect(closeoutRouteFor(snapshot)).toBeUndefined();
  expect(commandRoute(closeoutRouteFor(snapshot))).toEqual({});
});
