import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Window } from "happy-dom";
import { insertQueuedItem, listImprovementDeliveries, type Db } from "../src/db";
import {
  deliverImprovements,
  syncImprovementOutcomes,
  type StartIssueSession,
} from "../src/improvements";
import { createFakeImprovementLinear } from "../src/linear";
import {
  parseAttention,
  parseFollowThrough,
  parseImprovementDetail,
  parseImprovementList,
} from "../src/dashboard/src/improvements";
type Node = {
  value: string;
  checked: boolean;
  scrollTop: number;
  textContent: string | null;
  click(): void;
  focus(): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  dispatchEvent(event: unknown): boolean;
  requestSubmit(submitter?: Node): void;
  querySelector(selector: string): Node | null;
};
type Route = { view: string; tab?: string; id: string | null };
const client = (path: string) => import(path);
const { createImprovements } = await client("../src/dashboard/src/client/improvements-page.ts");
const { matchRoute, retroRedirect, routePath } = (await client(
  "../src/dashboard/src/client/route.ts",
)) as {
  matchRoute(path: string): Route | null;
  retroRedirect(path: string): string | null;
  routePath(route: Route): string;
};
import {
  ALL,
  END,
  ONLY_A,
  insertMergeFact,
  insertPullRequest,
  recordSecondRetroItem,
  updateWorkItem,
  worldPg,
} from "./improvement-fixtures";
import { settleReactWork } from "../src/dashboard/src/client/settle-react";
import { requestTracker } from "./wait-for";

const DOM_GLOBALS = [
  "window",
  "document",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLButtonElement",
  "HTMLFormElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLTextAreaElement",
  "Event",
  "SubmitEvent",
  "CSS",
  "FormData",
  "location",
] as const;
const saved = new Map<string, unknown>();
let window: Window;

beforeEach(() => {
  network = requestTracker(30);
  window = new Window({ url: "http://paws.test/dashboard/improvements" });
  for (const name of DOM_GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
});

afterEach(async () => {
  await settle();
  await settleReactWork();
  for (const name of DOM_GLOBALS) (globalThis as Record<string, unknown>)[name] = saved.get(name);
  await window.happyDOM.close();
  for (const close of stores.splice(0)) await close();
});

const stores: (() => Promise<void>)[] = [];

function setMemberActive(db: Db, userId: string, active: boolean) {
  return db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: active ? 1 : 0 })
        .where(eq(q.t.workspaceMember.userId, userId)),
    ),
  );
}

const MERGE = "c0ffee1234567890c0ffee1234567890c0ffee12";
let network = requestTracker(30);

const settle = () => network.idle();

async function harness() {
  const linear = createFakeImprovementLinear();
  const starts: string[] = [];
  const startSession: StartIssueSession = async (target) => {
    starts.push(target.id);
    return { id: `session-${starts.length}`, url: null };
  };
  const w = await worldPg({ linear, startSession, dashboardUrl: "https://paws.test/" });
  stores.push(w.close);
  const second = await recordSecondRetroItem(w.db);
  const seen: { method: string; path: string }[] = [];
  const holds: { path: string; release: () => void }[] = [];
  let hold: RegExp | null = null;
  let who = "ada";
  const answers = new Map<string, () => Response>();
  const serve = (url: string | URL, init?: RequestInit) => network.track(() => answer(url, init));
  const answer = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const target = new URL(String(url));
    seen.push({ method: init?.method ?? "GET", path: `${target.pathname}${target.search}` });
    if (hold?.test(target.pathname)) {
      const gate = Promise.withResolvers<void>();
      holds.push({ path: target.pathname, release: gate.resolve });
      await network.held(gate.promise);
    }
    const request = new Request(target.toString(), {
      method: init?.method ?? "GET",
      ...(init?.body ? { body: init.body as string } : {}),
    });
    const canned = answers.get(target.pathname);
    if (canned) return canned();
    if (target.pathname === "/api/finding-groups")
      return Response.json({ groups: [], lastRun: null, canRun: false, enabled: true });
    const sessions = who === "admin" ? ALL : ONLY_A;
    const handled = await w.improvements(request, w.people[who]!, sessions);
    return handled ?? Response.json({ error: "Not found." }, { status: 404 });
  };
  let tick = () => {};
  let search = "";
  const counts: number[] = [];
  const page = createImprovements({
    counted: (total: number) => counts.push(total),
    fetch: serve as typeof fetch,
    poll: (next: () => void) => {
      tick = next;
      return () => {
        tick = () => {};
      };
    },
    csrf: () => "token",
    paint: (root: { innerHTML: string }, html: string) => {
      root.innerHTML = html;
    },
    location: () => ({ pathname: "/dashboard/improvements", search }),
    replaceSearch: (next: string) => {
      search = next;
    },
  });
  const root = window.document.createElement("div");
  window.document.body.append(root);
  const open = async (path: string) => {
    const [pathname, query = ""] = path.split("?");
    search = query ? `?${query}` : "";
    const route = matchRoute(pathname!);
    if (route?.view !== "improvements") throw new Error(`not an improvements route: ${path}`);
    page.mount(root, "http://paws.test", route, "ada@ws");
    await settle();
  };
  const find = (selector: string): Node => {
    const element = root.querySelector(selector);
    if (!element) throw new Error(`missing ${selector} in:\n${root.textContent}`);
    return element as unknown as Node;
  };
  const click = async (selector: string) => {
    find(selector).click();
    await settle();
  };
  const type = (selector: string, value: string) => {
    const input = find(selector);
    input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  };
  const submit = async (selector: string, submitter?: string) => {
    const form = find(selector);
    form.requestSubmit(submitter ? form.querySelector(submitter)! : undefined);
    await settle();
  };
  const deliver = (now = END + 60 * 60_000) =>
    deliverImprovements({
      store: w.db,
      owner: "test",
      linearFor: async () => linear,
      sourceUrl: (id) => `https://paws.test/dashboard/improvements/${id}`,
      now: () => now,
    });
  const sync = () =>
    syncImprovementOutcomes({ store: w.db, linearFor: async () => linear, now: w.now });
  return {
    w,
    second,
    linear,
    starts,
    root,
    page,
    requests: seen,
    counts,
    answers,
    holds,
    holdOn(pattern: RegExp | null) {
      hold = pattern;
    },
    as(name: string) {
      who = name;
    },
    open,
    find,
    click,
    type,
    submit,
    deliver,
    sync,
    poll: async () => {
      tick();
      await settle();
    },
    text: () => root.textContent ?? "",
  };
}

describe("improvement routes", () => {
  test("review and item paths round-trip", () => {
    for (const path of ["/improvements", "/improvements/01JIMPROVEMENT"])
      expect(routePath(matchRoute(path)!)).toBe(path);
    expect(matchRoute("/improvements/reports")).toBeNull();
    expect(matchRoute("/improvements/a/b")).toBeNull();
  });

  test("old retro, report, history and settings links land on the inbox's retro items", () => {
    for (const path of [
      "/retros",
      "/retros/r1",
      "/improvements/reports/r1",
      "/improvements/history",
      "/improvements/settings",
    ])
      expect(retroRedirect(path)).toBe("/improvements?source=weekly");
    expect(retroRedirect("/improvements")).toBeNull();
    expect(retroRedirect("/findings")).toBeNull();
  });
});

describe("improvement inbox contract", () => {
  test("the page parses what the improvement routes answer", async () => {
    const t = await harness();
    const id = t.w.retro.a;
    const read = async (path: string) => (await t.w.api("ada", path)).body;
    expect(parseImprovementList(await read("/api/improvements")).ok).toBe(true);
    expect(parseImprovementDetail(await read(`/api/improvements/${id}`)).ok).toBe(true);
    expect(parseFollowThrough(await read(`/api/improvements/${id}/follow-through`)).ok).toBe(true);
    expect(parseAttention(await read("/api/improvements/attention")).ok).toBe(true);
    expect(parseImprovementList({ items: [{ id: 1 }], counts: {} }).ok).toBe(false);
  });
});

describe("improvement inbox", () => {
  test("lists each item once, with filters", async () => {
    const t = await harness();
    await t.open("/improvements");
    const rows = [...t.root.querySelectorAll("[data-improvement-row]")].map((row) =>
      row.getAttribute("data-improvement-row"),
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows).size).toBe(rows.length);
    expect(t.text()).toContain("Weekly retro");
    expect(t.requests.some((r) => r.path.startsWith("/api/status"))).toBe(false);

    const source = t.find('[data-improvement-filter="source"]');
    source.value = "weekly";
    source.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settle();
    const shown = [...t.root.querySelectorAll("[data-improvement-row]")].map(
      (row) => row.textContent,
    );
    expect(shown).toHaveLength(2);
    expect(shown.every((text) => text?.includes("Weekly retro"))).toBe(true);
    expect(t.requests.at(-1)?.path).toContain("source=weekly");
    const again = t.find('[data-improvement-filter="source"]');
    again.value = "daily";
    again.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settle();
    expect(t.root.querySelectorAll("[data-improvement-row]")).toHaveLength(0);
    expect(t.requests.at(-1)?.path).toContain("source=daily");
  });

  test("report source → one issue → explicit delegation → merged awaiting verification → verified", async () => {
    const t = await harness();
    const id = t.w.retro.a;
    await t.open(`/improvements/${id}?source=weekly`);
    expect(t.find('[data-improvement-choice="create"]').getAttribute("aria-pressed")).toBe("true");
    expect(t.text()).toContain("Paws files one issue in this team");

    t.holdOn(/\/decision$/);
    t.find('[data-improvement-form="create"] button[type="submit"]').click();
    await settle();
    t.find('[data-improvement-form="create"] button[type="submit"]').click();
    await settle();
    expect(t.holds).toHaveLength(1);
    expect(
      t.find('[data-improvement-form="create"] button[type="submit"]').hasAttribute("disabled"),
    ).toBe(true);
    t.holdOn(null);
    t.holds[0]!.release();
    await settle();
    expect(t.text()).toContain("Accepted. Paws files the issue");
    expect(t.text()).toContain("Filing");

    t.linear.fail("createIssue", "lose");
    await t.deliver();
    await t.poll();
    expect(t.text()).toContain("Checking with Linear");
    expect(t.text()).toContain("never files a second issue");
    expect(t.text()).toContain("Accepted");

    await t.deliver(END + 24 * 60 * 60_000);
    await t.poll();
    expect(t.linear.created).toHaveLength(1);
    expect(t.text()).toContain("IMP-1");
    expect(t.text()).toContain("Delegate to Paws");
    expect(t.starts).toEqual([]);

    await t.click('[data-improvement-action="delegate"]');
    expect(t.starts).toHaveLength(1);
    expect(t.root.querySelector('[data-improvement-action="delegate"]')).toBeNull();

    const issueId = (await listImprovementDeliveries(t.w.db, id))[0]!.remoteId!;
    await insertQueuedItem(t.w.db, { id: "work-x", sessionKey: "session-a", now: END + 2_500 });
    await updateWorkItem(t.w.db, "work-x", { linearIssueId: issueId, state: "running" });
    await t.sync();
    await t.poll();
    expect(t.text()).toContain("Working");

    await updateWorkItem(t.w.db, "work-x", { state: "merged" });
    await insertPullRequest(t.w.db, "work-x", 42, END);
    await insertMergeFact(t.w.db, "work-x", MERGE, END + 3_000);
    await t.sync();
    await t.poll();
    expect(t.text()).toContain("Merged · awaiting verification");
    expect(t.text()).toContain("does not prove the change is deployed");
    expect(t.find('[data-improvement-draft="revision"]').value).toBe(MERGE);

    t.type('[data-improvement-draft="check"]', "Weekly retro push-recovery questions");
    t.type('[data-improvement-draft="result"]', "None in the two retros after the merge.");
    t.type('[data-improvement-draft="url"]', "https://linear.app/x/retro");
    await t.poll();
    expect(t.find('[data-improvement-draft="check"]').value).toBe(
      "Weekly retro push-recovery questions",
    );
    await t.submit('[data-improvement-form="verification"]');
    expect(t.text()).toContain("Verification recorded.");
    expect(t.text()).toContain("Verified");
    const history = t.find(".improvement-history");
    expect(history.textContent).toContain("Weekly retro push-recovery questions");
    expect(history.textContent).toContain("None in the two retros after the merge.");
    expect(history.textContent).toContain(MERGE);
    expect(history.querySelector('a[href="https://linear.app/x/retro"]')).toBeTruthy();
    expect(t.starts).toHaveLength(1);
  });

  test("a second item links known work by default and can add an evidence comment", async () => {
    const t = await harness();
    const retroAccept = await t.w.api("ada", `/api/improvements/${t.w.retro.a}/decision`, {
      expectedVersion: 1,
      decision: { kind: "accept", proposalVersion: 1, intent: { kind: "link", issue: "PAS-60" } },
    });
    expect(retroAccept.body.status).toBe("decided");
    t.linear.issues.set("issue-open", {
      id: "issue-open",
      identifier: "PAS-60",
      url: "https://linear.app/x/PAS-60",
      teamId: "team-a",
      state: "open",
      delegated: false,
    });
    await t.deliver();
    await t.open(`/improvements/${t.second}`);
    expect(t.find('[data-improvement-choice="link"]').getAttribute("aria-pressed")).toBe("true");
    expect(t.find('[data-improvement-draft="issue"]').value).toBe("PAS-60");
    expect(t.text()).toContain("posts nothing to it");
    const comment = t.find('[data-improvement-draft="comment"]');
    comment.checked = true;
    comment.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settle();
    expect(t.text()).toContain("Link and add evidence");
    t.type('[data-improvement-draft="criterion"]', "No timing finding in src/a.ts for a week.");
    await t.submit('[data-improvement-form="link"]');
    expect(t.text()).toContain("Accepted. Paws confirms the link");
    expect(
      (await listImprovementDeliveries(t.w.db, t.second)).map((d) => d.operation).sort(),
    ).toEqual(["evidence_comment", "link_issue"]);
  });

  test("reject asks for a reason, files nothing and stays in history", async () => {
    const t = await harness();
    const id = t.w.retro.a;
    await t.open(`/improvements/${id}`);
    await t.click('[data-improvement-choice="reject"]');
    expect(t.find('[data-improvement-draft="reason"]').hasAttribute("required")).toBe(true);
    t.type('[data-improvement-draft="reason"]', "Tracked in the runbook");
    await t.submit('[data-improvement-form="reject"]');
    expect(t.text()).toContain("Rejected by");
    expect(t.text()).toContain("No issue was filed");
    expect(await listImprovementDeliveries(t.w.db, id)).toEqual([]);
  });

  test("a decision from another tab answers stale and shows the current state", async () => {
    const t = await harness();
    const id = t.w.retro.a;
    await t.open(`/improvements/${id}`);
    const other = await t.w.api("bea", `/api/improvements/${id}/decision`, {
      expectedVersion: 1,
      decision: { kind: "reject", reason: "Covered by PAS-60" },
    });
    expect(other.body.status).toBe("decided");
    await t.submit('[data-improvement-form="create"]');
    expect(t.text()).toContain("Someone changed this improvement after you opened it");
    expect(t.text()).toContain("Covered by PAS-60");
    expect(await listImprovementDeliveries(t.w.db, id)).toEqual([]);
  });

  test("late answers for an earlier selection, page or version are dropped", async () => {
    const t = await harness();
    const a = t.w.retro.a;
    await t.open(`/improvements/${a}`);
    t.holdOn(new RegExp(`/api/improvements/${t.second}`));
    await t.open(`/improvements/${t.second}`);
    t.holdOn(null);
    await t.open(`/improvements/${a}`);
    for (const held of t.holds) held.release();
    await settle();
    expect(t.find("[data-improvement]").getAttribute("data-improvement")).toBe(a);

    t.holdOn(/\/api\/improvements\/[^/]+$/);
    await t.poll();
    t.holdOn(null);
    const decided = await t.w.api("ada", `/api/improvements/${a}/decision`, {
      expectedVersion: 1,
      decision: { kind: "reject", reason: "Not recurring" },
    });
    expect(decided.body.status).toBe("decided");
    await t.poll();
    expect(t.text()).toContain("Rejected by");
    for (const held of t.holds.splice(0)) held.release();
    await settle();
    expect(t.text()).toContain("Rejected by");
    expect(t.text()).not.toContain("Create issue");
  });

  test("selection, evidence expansion and the list scroll survive polling; phone back keeps filters", async () => {
    const t = await harness();
    const id = t.w.retro.a;
    await t.open(`/improvements/${id}?source=weekly`);
    const back = t.find("[data-improvement-back]");
    expect(back.getAttribute("href")).toBe("/dashboard/improvements?source=weekly");
    expect(t.find(`[data-improvement-row="${id}"]`).getAttribute("aria-current")).toBe("true");
    const pane = t.find('[data-scroll-key="list"]');
    pane.scrollTop = 40;
    await t.click('[data-improvement-choice="reject"]');
    t.type('[data-improvement-draft="reason"]', "Half typed");
    await t.poll();
    expect(t.find('[data-improvement-draft="reason"]').value).toBe("Half typed");
    expect(t.find('[data-scroll-key="list"]').scrollTop).toBe(pane.scrollTop);
    expect(t.find(`[data-improvement-row="${id}"]`).getAttribute("aria-current")).toBe("true");
    await t.open("/improvements?source=weekly");
    expect(t.find(`[data-improvement-row="${id}"]`).getAttribute("aria-current")).toBeNull();
    expect(t.requests.filter((r) => r.path.includes("/evidence")).length).toBe(0);
  });

  test("a missing item and a lost permission explain themselves", async () => {
    const t = await harness();
    await t.open("/improvements/01UNKNOWNIMPROVEMENT");
    expect(t.text()).toContain("not in your inbox");
    await t.open("/improvements");
    await setMemberActive(t.w.db, "user-ada", false);
    await t.poll();
    expect(t.text()).toContain("Your workspace access changed");
    expect(t.text()).toContain("Showing the last list Paws read");
  });

  test("the navigation count clears on lost access and drops a late answer for an earlier reader", async () => {
    const t = await harness();
    await t.open("/improvements");
    expect(t.counts.at(-1)).toBe(2);
    await setMemberActive(t.w.db, "user-ada", false);
    await t.poll();
    expect(t.counts.at(-1)).toBe(0);
    await setMemberActive(t.w.db, "user-ada", true);
    t.holdOn(/\/attention$/);
    const late = t.page.refreshCount("http://paws.test");
    await settle();
    t.page.resetCount();
    t.holdOn(null);
    for (const held of t.holds.splice(0)) held.release();
    await late;
    expect(t.counts.at(-1)).toBe(0);
  });

  test("a mutation answer after navigating away leaves the new item alone", async () => {
    const t = await harness();
    const a = t.w.retro.a;
    await t.open(`/improvements/${a}`);
    await t.click('[data-improvement-choice="reject"]');
    t.type('[data-improvement-draft="reason"]', "Not recurring");
    t.holdOn(/\/decision$/);
    await t.submit('[data-improvement-form="reject"]');
    expect(t.holds).toHaveLength(1);
    t.holdOn(null);
    await t.open(`/improvements/${t.second}`);
    t.type('[data-improvement-draft="criterion"]', "Draft for the second item");
    t.holds[0]!.release();
    await settle();
    expect(t.find("[data-improvement]").getAttribute("data-improvement")).toBe(t.second);
    expect(t.find('[data-improvement-draft="criterion"]').value).toBe("Draft for the second item");
    expect(t.text()).not.toContain("Rejected. It stays in history");
    expect(t.page.view().busy).toBeNull();
  });

  test("polling keeps every row Show more loaded and its next page", async () => {
    const t = await harness();
    await t.open("/improvements");
    const full = t.page.view().list;
    const pages = [0, 1, 2].map((n) => ({
      ...full,
      items: Array.from({ length: 100 }, (_, i) => ({
        ...full.items[0],
        id: `item-${n * 100 + i}`,
      })),
      nextCursor: n < 2 ? `c${n + 1}` : null,
    }));
    t.page.view().list = {
      ...pages[0],
      items: [...pages[0]!.items, ...pages[1]!.items],
      nextCursor: "c2",
    };
    const listed = t.w.improvements;
    t.w.improvements = async (...args: Parameters<typeof listed>) => {
      const url = new URL(args[0].url);
      if (url.pathname !== "/api/improvements") return listed(...args);
      const cursor = url.searchParams.get("cursor");
      return Response.json(pages[cursor ? Number(cursor.slice(1)) : 0]);
    };
    await t.poll();
    expect(t.page.view().list.items).toHaveLength(200);
    expect(t.page.view().list.nextCursor).toBe("c2");
  });

  test("a mutation answer after leaving and returning to the item stays stale", async () => {
    const t = await harness();
    const a = t.w.retro.a;
    await t.open(`/improvements/${a}`);
    await t.click('[data-improvement-choice="reject"]');
    t.type('[data-improvement-draft="reason"]', "Not recurring");
    t.holdOn(/\/decision$/);
    await t.submit('[data-improvement-form="reject"]');
    expect(t.holds).toHaveLength(1);
    t.holdOn(null);
    await t.open(`/improvements/${t.second}`);
    await t.open(`/improvements/${a}`);
    t.holds[0]!.release();
    await settle();
    expect(t.page.view().message).toBe("");
    expect(t.page.view().error).toBeNull();
    expect(t.page.view().busy).toBeNull();
  });
});
