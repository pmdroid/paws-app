import { expect } from "@playwright/test";
import type { RepositoryChecksView } from "../../src/dashboard";
import { statusApi, type Screen } from "./screen";

const path = "/repositories/acme/web";
const checks = "/api/repositories/acme/web/checks";
const plain = { skippedBy: [], addedBy: [] };
const view: RepositoryChecksView = {
  repository: "acme/web",
  mainCommit: "4f0c2d19aa73b1e6d0c5",
  policyDigest: "sha256:9d1f",
  checks: [
    {
      ...plain,
      id: "test",
      kind: "command",
      fast: true,
      timeoutSeconds: 180,
      file: ".agents/closeout.yaml",
      except: ["**/*.md"],
      skippedBy: ["docs"],
    },
    {
      ...plain,
      id: "independent-review",
      kind: "review",
      file: ".agents/closeout.yaml",
      minChangedLines: 20,
    },
    {
      ...plain,
      id: "blackbox",
      kind: "verify",
      file: ".agents/closeout.yaml",
      paths: ["src/**", "packages/checkout/**"],
      after: ["test"],
      plugin: {
        id: "black-box-verifier",
        label: "black-box-verifier",
        hold: "blackbox needs the black-box-verifier plugin, which isn't installed.",
      },
    },
    {
      ...plain,
      id: "site/page-speed",
      kind: "verify",
      file: "apps/site/.agents/checks.yaml",
      paths: ["apps/site/**"],
      optional: true,
      addedBy: ["storefront"],
      plugin: { id: "page-speed", label: "Page speed", version: "1.2.0" },
    },
  ],
  routes: [
    { name: "small-docs", profile: "docs" },
    { name: "backend", profile: null },
  ],
};
const previewed: RepositoryChecksView = {
  ...view,
  preview: {
    checks: [
      { id: "test", runs: false, reason: "skipped by profile docs of route small-docs" },
      { id: "independent-review", runs: true },
      { id: "blackbox", runs: false, reason: "no changed path matches src/**" },
      { id: "site/page-speed", runs: false, reason: "optional, no profile added it" },
    ],
  },
};
const api = {
  ...statusApi(),
  "/api/repositories": { repositories: ["acme/billing", "acme/web"] },
  [checks + "?policy=1"]: view,
  ["/api/repositories/acme/billing/checks?policy=1"]: { ...view, repository: "acme/billing" },
  [`${checks}?paths=docs%2Fguide.md&route=small-docs&policy=1`]: previewed,
};
const widths = [1440, 390];

export default [
  { name: "repositories", path: "/repositories", api, widths },
  {
    name: "repository-checks",
    path,
    api,
    widths,
    async act(page) {
      const row = page.locator('[data-check="test"]');
      const heading = row.locator("summary");
      await expect(heading).toContainText("Fast");
      await heading.press("Enter");
      await expect(row.locator(".check-details")).toBeVisible();
      await heading.press("Enter");
      await expect(row.locator(".check-details")).toBeHidden();
      await expect(heading).toBeFocused();
    },
  },
  {
    name: "repository-checks-preview",
    path,
    api,
    widths,
    async act(page) {
      await page.getByLabel("Preview changed files").selectOption("custom");
      await page
        .getByLabel("Changed files", { exact: false })
        .and(page.locator("textarea"))
        .fill("docs/guide.md");
      await page.getByLabel("Routing rule").selectOption("small-docs");
      await page.getByRole("button", { name: "Show checks" }).click();
      await page.getByText("skipped by profile docs").waitFor();
    },
  },
  {
    name: "repository-checks-invalid",
    path,
    api: {
      ...api,
      [checks + "?policy=1"]: {
        ...view,
        checks: [],
        policyDigest: null,
        error: ".agents/closeout.yaml: items.0.kind is missing.",
        problem: { file: ".agents/closeout.yaml", kind: "invalid" },
      },
    },
    widths,
  },
] satisfies Screen[];
