import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bulkArchiveSummary, createBulkArchive } from "./bulk-archive";

const realFetch = globalThis.fetch;
const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
let sent: { itemId: string; version: number; archived: boolean }[] = [];
let versions: Record<string, number> = {};
let replies: Record<string, { status: number; stale?: boolean }> = {};
let page: Window;

function row(id: string, version: number, options: { archived?: boolean; hidden?: boolean } = {}) {
  return `<div class="issue-row" data-issue-id="${id}" data-issue-archivable="true" data-issue-version="${version}"${options.archived ? ' data-issue-archived="true"' : ""}${options.hidden ? " hidden" : ""}></div>`;
}

function paint(rows: string) {
  page.document.body.innerHTML = `<div class="issue-list"><div data-issue-bulk-bar hidden>
    <button data-issue-bulk="archive" hidden></button><button data-issue-bulk="restore" hidden></button>
    <p data-issue-bulk-result hidden><span data-issue-bulk-text></span><button data-action="issue-bulk-retry" hidden></button></p>
    </div>${rows}</div>`;
}

beforeEach(() => {
  sent = [];
  replies = {};
  versions = { "PAWS-1": 3, "PAWS-2": 3, "PAWS-3": 3 };
  page = new Window();
  Object.defineProperty(globalThis, "document", { configurable: true, value: page.document });
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as (typeof sent)[number];
    sent.push(body);
    const reply = replies[body.itemId] ?? { status: 200 };
    if (reply.status === 200) versions[body.itemId] = body.version + 1;
    return Response.json(reply.stale ? { error: "changed", stale: true } : {}, {
      status: reply.status,
    });
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
  else delete (globalThis as { document?: unknown }).document;
  await page.happyDOM.close();
});

const root = () => page.document.querySelector(".issue-list") as unknown as HTMLElement;
const text = (selector: string) => page.document.querySelector(selector)?.textContent ?? "";

test("bulk archive confirms the exact count, skips hidden matches and retries only the unresolved", async () => {
  const questions: string[] = [];
  let answer = false;
  const selected = new Set(["PAWS-1", "PAWS-2", "PAWS-3", "PAWS-4"]);
  const current = () =>
    row("PAWS-1", versions["PAWS-1"]!) +
    row("PAWS-2", versions["PAWS-2"]!) +
    row("PAWS-3", versions["PAWS-3"]!) +
    row("PAWS-4", 1, { hidden: true });
  paint(current());
  const bulk = createBulkArchive({
    selected,
    reload: async () => paint(current()),
    confirm: (message) => {
      questions.push(message);
      return answer;
    },
  });
  bulk.sync(root());
  expect(text('[data-issue-bulk="archive"]')).toBe("Archive selected (3)");
  expect(page.document.querySelector("[data-issue-bulk-bar]")?.hasAttribute("hidden")).toBe(false);
  expect(page.document.querySelector('[data-issue-bulk="restore"]')?.hasAttribute("hidden")).toBe(
    true,
  );

  await bulk.start(root(), true);
  expect(questions).toEqual(["Archive 3 tasks? Only the tasks you selected change."]);
  expect(sent).toEqual([]);

  answer = true;
  replies = { "PAWS-2": { status: 409, stale: true }, "PAWS-3": { status: 404 } };
  versions["PAWS-2"] = 4;
  await bulk.start(root(), true);
  expect(sent.map((body) => [body.itemId, body.version])).toEqual([
    ["PAWS-1", 3],
    ["PAWS-2", 3],
    ["PAWS-3", 3],
  ]);
  expect(text("[data-issue-bulk-text]")).toBe(
    "Archived 1 of 3 tasks. 1 task changed since you looked. 1 task could not be archived.",
  );
  expect(page.document.querySelector("[data-issue-bulk-result]")?.hasAttribute("hidden")).toBe(
    false,
  );
  expect(selected.has("PAWS-1")).toBe(false);

  sent = [];
  replies = {};
  await bulk.retry();
  expect(questions.at(-1)).toBe("Retry archiving 2 tasks at their current versions?");
  expect(sent.map((body) => [body.itemId, body.version])).toEqual([
    ["PAWS-2", 4],
    ["PAWS-3", 3],
  ]);
  expect(text("[data-issue-bulk-text]")).toBe("Archived 2 of 2 tasks.");
});

test("the summary counts restores", () => {
  expect(
    bulkArchiveSummary({
      archived: false,
      succeeded: ["A", "B"],
      stale: [],
      failed: [{ itemId: "C", version: 1 }],
    }),
  ).toBe("Restored 2 of 3 tasks. 1 task could not be restored.");
});
