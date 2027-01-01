import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server.browser";
import { createLiveStatusProvider } from "../live/provider";
import { esc } from "./format";
import { conversations } from "./inbox";
import { viewBoard } from "./issues-board";
import { renderMergeQueue } from "./merge-queue";
import { MEANING, statusLine, statusText } from "./meaning";
import { render, type RenderModel } from "./render";
import { joinMergeQueue, syncSteps } from "../../../db";
import {
  parseIssueDetailResponse,
  parseIssueListResponse,
  parseMergeQueueResponse,
  parseOverviewResponse,
} from "../contract";
import { PLAIN } from "../../../item-phase";
import {
  flowFile,
  issueWorld,
  labelled,
  REPOSITORY,
  workOn,
} from "../../../../test/issue-flow-world";

const ends: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
});

const HEAD = "a".repeat(40);
/* Invariant: Work in the merge queue whose run asks somebody before the merge. */
async function asked() {
  const world = await issueWorld({ "ask-after.yaml": flowFile("ask-after") });
  ends.push(() => world.end());
  await world.hand("A-1", labelled("A-1", "ask after"));
  await world.settle();
  const work = await workOn(world, "A-1");
  await work.begin();
  await work.commit(HEAD);
  await work.event("turn_ended");
  await work.pass(HEAD);
  await work.states();
  await world.answer("A-1", "ok", "go");
  await world.settle();
  await work.publish(HEAD);
  await work.states();
  await joinMergeQueue(world.db, {
    ...{ itemId: work.id, repository: REPOSITORY, now: world.clock.now() },
  });
  return world;
}
type World = Awaited<ReturnType<typeof asked>>;
const providerOf = (world: World, userId: string, seen?: World["sights"]["seen"]) => {
  return createLiveStatusProvider(world.db, {
    ...{ now: () => new Date(world.clock.now()), env: {} },
    viewer: { workspaceId: "workspace", userId },
    runSights: seen ? { ...world.sights, seen } : world.sights,
  });
};

function parsed<T>(result: { ok: true; response: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new Error(result.error);
  return result.response;
}
const json = async (value: unknown): Promise<unknown> => JSON.parse(JSON.stringify(await value));

const noTools = {
  focusSearch: () => {},
  ...{ control: undefined, search: "", update: () => {}, summary: () => {} },
  newWork: {} as never,
};
async function pagesOf(provider: ReturnType<typeof providerOf>, key: string) {
  const overview = parsed(parseOverviewResponse(await json(provider.overview())));
  const list = parsed(parseIssueListResponse(await json(provider.issues())));
  const issue = parsed(parseIssueDetailResponse(await json(provider.issue(key))));
  const mergeQueue = parsed(parseMergeQueueResponse(await json(provider.mergeQueue())));
  const show = (model: Partial<RenderModel> & Pick<RenderModel, "route">) =>
    render({ phase: "ready", error: null, engineUrl: null, ...model } as RenderModel).content;
  const thread = conversations(overview).find(({ id }) => id === key);
  return {
    statuses: {
      overview: overview.issues.find(({ id }) => id === key)!.status,
      list: list.issues.find(({ id }) => id === key)!.status,
      issue: issue.issue.status,
      mergeQueue: mergeQueue.issues.find(({ id }) => id === key)!.status,
    },
    thread,
    html: {
      overview: show({ route: { view: "overview" }, overview }),
      board: renderToStaticMarkup(viewBoard(overview, null, () => null, undefined, noTools)),
      list: show({ route: { view: "issues", id: null }, issues: list }),
      issue: show({ route: { view: "issues", id: key }, issue }),
      mergeQueue: renderMergeQueue(mergeQueue),
    },
  };
}

test("the same work has the same line and meaning on every page", async () => {
  const world = await asked();
  const { statuses, thread, html } = await pagesOf(providerOf(world, "bo"), "A-1");
  const status = statuses.list;
  expect(status).toMatchObject({ means: "person", step: { id: "land" }, who: { kind: "you" } });
  for (const other of Object.values(statuses)) expect(other).toEqual(status);
  expect(thread).toMatchObject({ means: status.means, status: statusText(status) });
  for (const page of ["overview", "board", "list", "mergeQueue"] as const)
    expect(html[page]).toContain(esc(statusText(status)));
  expect(html.issue).toContain(`<h2 role="status">${esc(statusLine(status))}</h2>`);
  for (const page of Object.values(html)) expect(page).toContain(MEANING[status.means].label);
});

test("a person who may not see the run reads its meaning on every page and no word of its steps", async () => {
  const world = await asked();
  const { title, steps } = (await world.runOf("A-1")).definition;
  const words = [title, "Ask a person", "Look at the change", ...Object.keys(steps)];
  const hidden = providerOf(world, "cy", () => syncSteps(() => new Map()));
  const { statuses, thread, html } = await pagesOf(hidden, "A-1");
  for (const status of Object.values(statuses))
    expect(status).toMatchObject({
      ...{ means: "person", line: PLAIN.person, step: null, who: null, act: null, facts: {} },
    });
  expect(thread).toMatchObject({ status: PLAIN.person });
  const detail = (await hidden.issue("A-1"))!;
  expect(detail.statusParts).toEqual({ detail: null, steps: [], rounds: [] });
  const shown = (await providerOf(world, "bo").issue("A-1"))!;
  expect(shown.statusParts.steps.map(({ id }) => id)).toContain("land");
  for (const page of Object.values(html)) {
    expect(page).toContain(PLAIN.person);
    for (const word of words.filter((one) => /[ ]/.test(one))) expect(page).not.toContain(word);
  }
});
