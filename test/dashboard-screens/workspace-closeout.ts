import { statusApi, type Screen } from "./screen";

const COMMIT = "c5dbeb1f0a94d27e6b3c8815f2d07a46e9b1c350";
const PATH = "/api/settings/closeout-summary";
const lint = { id: "lint" };
const test = {
  id: "test",
  ci: "test (1/6)",
  select: { runner: "bun", max_selected: 40, always: ["smoke.test.ts"] },
};

export default [
  {
    name: "workspace-closeout",
    path: "/workspace/closeout",
    api: {
      ...statusApi(),
      [PATH]: {
        repositories: [
          { repository: "acme/paws-app", commit: COMMIT, rerun: null, checks: [lint, test] },
        ],
      },
    },
    ready: "[data-closeout-repo]",
  },
  {
    name: "workspace-closeout-policies",
    path: "/workspace/closeout",
    api: {
      ...statusApi(),
      [PATH]: {
        repositories: [
          {
            repository: "acme/api",
            commit: "7be20d4c93f15a8e60d2b7714c9fa38e05d6612b",
            rerun: { conflict: { run: ["lint", "test"], reviews: false }, ci: { run: "failed" } },
            checks: [
              { id: "lint", ci: "lint, format, types" },
              { id: "typecheck", ci: "lint, format, types" },
              {
                id: "test",
                ci: "test (*)",
                since: ["bun", "test", "--changed={since}"],
                select: {
                  runner: "bun",
                  max_selected: 120,
                  always: ["test/boundaries.test.ts", "test/smoke.test.ts"],
                  full_on: ["bun.lock", "bunfig.toml", "**/tsconfig*.json"],
                },
              },
            ],
          },
          {
            repository: "acme/mobile",
            commit: "19c4e6fa7d3b52c80e917a6df4b2083c5ea71d64",
            error: "/rerun/ci/run must be equal to one of the allowed values",
          },
          { repository: "acme/website", error: "Paws hasn't fetched this repository yet" },
        ],
      },
    },
    ready: "[data-closeout-repo]",
  },
] satisfies Screen[];
