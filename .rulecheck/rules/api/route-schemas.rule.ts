import { defineRule } from "@pmdroid/rulecheck";

/* Why: The metrics inventory spells out paths even when a dashboard entry is generated.
   The HTTP contract test checks each method against the evaluated exports. */
export default defineRule({
  id: "api/route-schemas",
  kind: "consistency",
  paths: ["src/**/*.ts", "test/**/*.ts"],
  consistency: {
    form: "subset",
    left: {
      name: "api-routes",
      paths: ["src/server/request-routes/*.ts", "test/dashboard-routes/*.ts"],
      extract:
        "(?m)(?:^[ \\t]*|[\"'`][A-Z* ]+(?:[\"'`]\\s*,\\s*[\"'`]| ))(/api/[^\\s\"'`$]+)(?:[\"'`]|$)",
    },
    right: {
      name: "contract-paths",
      paths: [
        "src/**/http-contracts.ts",
        "src/dashboard/src/contract.ts",
        "src/dashboard/src/findings.ts",
        "src/dashboard/src/finding-groups.ts",
        "src/dashboard/src/issue-starts.ts",
        "src/work-files/publisher.ts",
        "test/http-contract-exceptions.ts",
      ],
      extract:
        "(?:(?:path\\s*:|const\\s+\\w+\\s*=)\\s*[\"'`]|[\"'][A-Z*]+ )(/api/[^\\s\"'`$]+)[\"'`]",
    },
  },
  remediation:
    "Declare the full /api/ path and response schemas in the owning http-contracts.ts, export the route in HTTP_CONTRACTS and run bun test test/http-contracts.test.ts.",
  fixtures: [
    {
      files: [
        {
          path: "test/dashboard-routes/items.ts",
          content: 'api("GET POST", "/api/items", "canonical", "src/items")',
        },
        { path: "src/items/http-contracts.ts", content: 'path: "/api/items/:id"' },
      ],
      expectFindings: [{ path: "test/dashboard-routes/items.ts", line: 1, column: 18 }],
    },
    {
      files: [
        { path: "src/server/request-routes/items.ts", content: "/health\n/api/items/:id\n" },
        { path: "src/items/http-contracts.ts", content: 'path: "/api/items"' },
      ],
      expectFindings: [{ path: "src/server/request-routes/items.ts", line: 2, column: 1 }],
    },
    {
      files: [
        { path: "test/dashboard-routes/items.ts", content: 'api("GET", "/api/items/:id")' },
        {
          path: "src/server/request-routes/items.ts",
          content: "/api/items\n/api/items/:id\n/api/media\n/health",
        },
        {
          path: "src/items/http-contracts.ts",
          content: 'const path = "/api/items";\nroute({ path: "/api/items/:id", responses })',
        },
        { path: "test/http-contract-exceptions.ts", content: '"GET /api/media": "File bytes"' },
      ],
      expectFindings: [],
    },
  ],
});
