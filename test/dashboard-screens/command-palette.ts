import type { Page } from "@playwright/test";
import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { shown } from "../../src/dashboard/test/place";
import type { Where } from "../../src/dashboard/src/work-place";
import { statusApi, type Screen } from "./screen";

const EXPORT = "Audit log export";
const INTAKE = "Intake";
const LIMITS = "Rate limits";

const ROWS: [number, string, Where, string | null, string, pull?: number][] = [
  [118, "Choose a retention window for raw events", "answer", EXPORT, "Claude"],
  [112, "Import job fails on empty archives", "retry", INTAKE, "Codex"],
  [109, "Pick the default page size for exports", "answer", EXPORT, "Claude"],
  [107, "Ask before a workspace passes its hourly limit", "answer", LIMITS, "Gemini"],
  [115, "Stream large attachments to object storage", "agent", INTAKE, "Codex"],
  [116, "Show the export's progress on the download page", "agent", EXPORT, "Claude"],
  [117, "Retry a webhook with a longer wait each time", "agent", null, "Claude"],
  [110, "Sign download links on the server", "delivery", EXPORT, "Codex", 482],
  [113, "Close idle database connections", "delivery", null, "Claude", 485],
  [119, "Let admins cancel an export", "slot", EXPORT, "Gemini"],
  [120, "Record who downloaded an export", "slot", EXPORT, "Codex"],
  [121, "Read the archive's manifest first", "slot", INTAKE, "Claude"],
  [108, "Limit uploads to 200 MB for each file", "merged", LIMITS, "Claude", 478],
  [106, "Show the remaining rate limit in the API response", "merged", LIMITS, "Codex", 476],
  [105, "Raise the export limit for paid workspaces", "merged", LIMITS, "Claude", 475],
  [104, "Move thumbnails to a background job", "merged", INTAKE, "Claude", 471],
  [103, "Drop the unused events table", "merged", null, "Codex", 470],
];

const full = fullStatusFixture();
const template = full.items[0]!;
full.items = ROWS.map(([number, title, where, project, agent, pull]) => {
  const id = `ENG-${number}`;
  const pr =
    pull === undefined
      ? null
      : { number: pull, url: `https://github.com/acme/platform/pull/${pull}` };
  return {
    ...template,
    id,
    title,
    ...shown(where),
    agent,
    project: project === null ? null : { id: project, name: project },
    blockers: [],
    pr: where === "merged" && pr ? { ...pr, mergedAt: "2026-10-09T19:40:00.000Z" } : pr,
    links: [],
    source: { label: "Linear", url: `https://linear.app/acme/issue/${id}` },
  };
});
full.mergeHistory = ROWS.filter(([, , where]) => where === "merged").map(([number]) => ({
  ...full.mergeHistory![0]!,
  itemId: `ENG-${number}`,
}));
full.mergeQueue = [];

const api = statusApi(full);

async function openPalette(page: Page, query = "") {
  await page.evaluate(() =>
    localStorage.setItem("paws.recentIssues", JSON.stringify(["ENG-110", "ENG-118", "ENG-112"])),
  );
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Jump to" }).fill(query);
}

export default [
  { name: "command-palette", path: "/issues?view=list", api, act: (page) => openPalette(page) },
  {
    name: "command-palette-results",
    path: "/issues?view=list",
    api,
    act: (page) => openPalette(page, "limit"),
  },
  {
    name: "command-palette-settings",
    path: "/issues?view=list",
    api,
    act: (page) => openPalette(page, "agent accounts"),
  },
  {
    name: "command-palette-none",
    path: "/issues?view=list",
    api,
    act: (page) => openPalette(page, "quarterly report"),
  },
  {
    name: "command-palette-new-work",
    path: "/issues?view=list",
    api,
    act: async (page) => {
      await openPalette(page, "new work");
      await page.keyboard.press("Enter");
    },
  },
] satisfies Screen[];
