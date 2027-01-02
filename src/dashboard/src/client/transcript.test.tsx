import { afterEach, expect, test } from "bun:test";
import type { TranscriptEntry } from "../contract";
import { openPage } from "./page-ui";
import { TranscriptPage } from "./transcript";

let close = async () => {};
afterEach(() => close());

async function opened(answer: Response) {
  const page = await openPage({
    person: null,
    address: "/runs/run-1/transcript",
    send: async () => answer.clone(),
    page: () => <TranscriptPage runId="run-1" />,
  });
  close = page.close;
  return page;
}

test.each([
  [401, "Sign in to Paws to read this transcript.", true],
  [404, "This run has no transcript you can read.", false],
  [500, "Paws responded 500. Retrying.", false],
])(
  "an answer with status %i links to Paws only when a sign-in helps",
  async (status, says, link) => {
    const page = await opened(Response.json({ error: "Sign in to Paws." }, { status }));
    await page.shows(says);
    expect(page.named("Open Paws") !== undefined).toBe(link);
  },
);

test("both sessions show, and only an entry that ended a turn is marked", async () => {
  const said = { at: "2026-12-31T20:06:12.562Z", kind: "system" as const };
  const entries: TranscriptEntry[] = [
    { ...said, session: 1, text: "First" },
    { ...said, session: 1, text: "Zzyzx", turnEnded: true },
    { ...said, session: 2, text: "Agent turn ended, I think" },
  ];
  const page = await opened(Response.json(entries));
  await page.click("Earlier sessions (1)");
  const sessions = page.all("section[aria-label^=Session]").map((section) => ({
    name: section.getAttribute("aria-label"),
    rows: [...section.querySelectorAll(".issue-feed-head b")].map((row) => row.textContent),
  }));
  expect(sessions).toEqual([
    { name: "Session 1", rows: ["Agent", "Zzyzx"] },
    { name: "Session 2", rows: ["Agent"] },
  ]);
});
