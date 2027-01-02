import { shown } from "../../src/dashboard/test/place";
import { fullStatusFixture, issueResource } from "../../src/dashboard/test/fixtures";
import { statusApi, type Screen } from "./screen";

const ID = "ENG-104";
const ITEM = "01K7ZB0000000000000000SHLF";

const DIFF = `diff --git a/src/labels.ts b/src/labels.ts
new file mode 100644
index 0000000000000000000000000000000000000000..8f1c2d3e4b5a69788796a5b4c3d2e1f001122334
--- /dev/null
+++ b/src/labels.ts
@@ -0,0 +1,5 @@
+import type { Shelf } from "./shelf";
+
+export function shelfLabel(shelf: Shelf): string {
+  return \`\${shelf.room} \${shelf.row}\`;
+}
diff --git a/src/shelf.ts b/src/shelf.ts
index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644
--- a/src/shelf.ts
+++ b/src/shelf.ts
@@ -3,6 +3,7 @@ export type Shelf = {
   id: string;
   room: string;
-  position: number;
+  row: number;
+  label?: string;
   books: string[];
 };
`;

const change = {
  itemId: ITEM,
  baseSha: "3f0a".repeat(10),
  headSha: "9b7c".repeat(10),
  folder: { name: "bookshelf", branch: "main", removed: false },
  suggestedBranch: "paws/shelf-4",
  accepted: null,
  lockFile: null,
  moreWork: null,
  commitCount: 2,
  commits: [
    { sha: "9b7c".repeat(10), subject: "Print the label of each shelf" },
    { sha: "51de".repeat(10), subject: "Give a shelf a row and a label" },
  ],
  fileCount: 2,
  files: [
    { path: "src/labels.ts", added: 5, removed: 0 },
    { path: "src/shelf.ts", added: 2, removed: 1 },
  ],
  diff: DIFF,
};

function api(answer: unknown): Record<string, unknown> {
  const full = fullStatusFixture();
  const item = full.items.find((entry) => entry.id === ID)!;
  Object.assign(item, {
    ...{ title: "Print a label for each shelf", pr: null, blockers: [] },
    ...shown("finished"),
  });
  const resource = issueResource(full, ID);
  return {
    ...statusApi(full),
    [`/api/issues/${ID}`]: {
      ...resource,
      costItemId: ITEM,
      session: { mirrorQuestions: false, pawsOnly: true, activities: [], questions: [] },
    },
    "/api/work/local-change": answer,
  };
}

const widths = [1440, 390];
const show: Screen["act"] = (page) => page.locator(".local-change").scrollIntoViewIfNeeded();

export default [
  { name: "issue-local-change", path: `/issues/${ID}`, api: api(change), widths, act: show },
  {
    name: "issue-local-change-refused",
    path: `/issues/${ID}`,
    api: api(change),
    widths,
    async act(page) {
      await page.route("**/api/work/local-change", (route) =>
        route.request().method() === "POST"
          ? route.fulfill({ status: 409, json: { outcome: "refused", reason: "source_moved" } })
          : route.fallback(),
      );
      await page.getByRole("button", { name: "Accept as a new branch" }).click();
      await page.getByText("Nothing was written.").waitFor();
    },
  },
  {
    name: "issue-local-change-accepted",
    path: `/issues/${ID}`,
    api: api({
      ...change,
      accepted: { branch: "paws/shelf-4", at: Date.parse("2026-10-09T22:10:00.000Z") },
    }),
    widths,
    act: show,
  },
] satisfies Screen[];
