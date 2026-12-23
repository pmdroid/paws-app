import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { openedView, fullStatusFixture, pageData, type FullStatus } from "../../test/fixtures";
import type { StatusQuestion, StatusSessionTimeline } from "../contract";
import { clearAllTextDrafts } from "./draft-store";
import { linkAskDraft, setLinkAskDraft } from "./link-ask";
import { createNewWork } from "./new-work";
import {
  questionAnswerDraft,
  resetQuestionAnswerStateForTest,
  setQuestionAnswerDraft,
} from "./question-answer";
import { render } from "./render";
import { setSessionMessageDraft } from "./session-message";
import { unmountReactRoots } from "./react-roots";
import { setWorkspaceReader } from "./workspace-identity";

function fakeTabStorage(): Storage & { raw: () => string } {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    setItem: (key: string, value: string) => void data.set(key, String(value)),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
    raw: () => [...data.values()].join(""),
  } as Storage & { raw: () => string };
}

let storageDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: fakeTabStorage(),
  });
  setWorkspaceReader(JSON.stringify(["u1", "w1", "member"]));
});

afterEach(() => {
  clearAllTextDrafts();
  resetQuestionAnswerStateForTest();
  setWorkspaceReader("");
  if (storageDescriptor) Object.defineProperty(globalThis, "sessionStorage", storageDescriptor);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
});

const ISSUE = { view: "issues", id: "ENG-103" } as const;

function page(snapshot: FullStatus): string {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...pageData(snapshot, ISSUE),
  }).content as string;
}

function withQuestion(patch: Partial<StatusQuestion> & { id: string }): FullStatus {
  const snapshot = fullStatusFixture();
  const base = snapshot.questions[0]!;
  snapshot.questions = [
    { ...base, runId: null, options: [], recommendedOption: null, answerable: true, ...patch },
  ];
  return snapshot;
}

function withLinkAsk(head: string): FullStatus {
  const snapshot = withQuestion({ id: "Q-HEAD" });
  snapshot.questions[0]!.linkAsk = {
    kind: "risk",
    head,
    title: "High-risk changes need your approval.",
    detail: "High-risk paths changed.",
    link: "",
    risk: { paths: ["src/a.ts"], summary: "Accepted.", findings: [] },
  };
  return snapshot;
}

function withSession(sessionId: string): FullStatus {
  const snapshot = withQuestion({ id: "Q-SESSION" });
  const item = snapshot.items.find((entry) => entry.id === "ENG-103")!;
  item.session = {
    id: sessionId,
    url: "https://linear.app/acme/issue/ENG-103",
    shared: [],
  };
  return snapshot;
}

function renderSession(snapshot: FullStatus, session: StatusSessionTimeline): string {
  const data = pageData(snapshot, ISSUE);
  data.issue = { ...data.issue!, session };
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...data,
  }).content as string;
}

describe("private drafts across reloads", () => {
  test("a changed head invalidates the guidance draft and never shows it again", () => {
    const old = withLinkAsk("aaaaaaa");
    expect(page(old)).toContain('data-link-ask="Q-HEAD"');
    setLinkAskDraft("Q-HEAD", "Use the old note");
    expect(page(withLinkAsk("aaaaaaa"))).toContain(">Use the old note</textarea>");
    expect(page(withLinkAsk("bbbbbbb"))).not.toContain("Use the old note");
    expect(page(withLinkAsk("aaaaaaa"))).not.toContain("Use the old note");
  });

  test("a changed workspace or user never reveals a draft", () => {
    const snapshot = withQuestion({ id: "Q-WORKSPACE" });
    page(snapshot);
    setQuestionAnswerDraft("Q-WORKSPACE", "Private answer");
    expect(page(withQuestion({ id: "Q-WORKSPACE" }))).toContain("Private answer");
    setWorkspaceReader(JSON.stringify(["u2", "w1", "member"]));
    expect(page(withQuestion({ id: "Q-WORKSPACE" }))).not.toContain("Private answer");
    setWorkspaceReader(JSON.stringify(["u1", "w2", "member"]));
    expect(page(withQuestion({ id: "Q-WORKSPACE" }))).not.toContain("Private answer");
    setWorkspaceReader(JSON.stringify(["u1", "w1", "member"]));
    expect(page(withQuestion({ id: "Q-WORKSPACE" }))).toContain("Private answer");
  });

  test("a changed session invalidates the message draft", () => {
    const session: StatusSessionTimeline = {
      pawsOnly: false,
      mirrorQuestions: false,
      messageItemId: "ENG-103",
      activities: [],
      questions: [],
    };
    const old = withSession("session-1");
    expect(renderSession(old, session)).toContain("data-session-message");
    setSessionMessageDraft("ENG-103", "Keep the session note");
    expect(renderSession(withSession("session-1"), session)).toContain("Keep the session note");
    expect(renderSession(withSession("session-2"), session)).not.toContain("Keep the session note");
  });

  test("discard clears only the matching draft and keeps another", () => {
    const snapshot = withQuestion({ id: "Q-DISCARD" });
    page(snapshot);
    setQuestionAnswerDraft("Q-DISCARD", "Drop this");
    setQuestionAnswerDraft("Q-KEEP", "Keep this");
    expect(questionAnswerDraft("Q-DISCARD")).toBe("Drop this");
    expect(questionAnswerDraft("Q-KEEP")).toBe("Keep this");
    setQuestionAnswerDraft("Q-DISCARD", null);
    expect(questionAnswerDraft("Q-DISCARD")).toBe("");
    expect(questionAnswerDraft("Q-KEEP")).toBe("Keep this");
    // A link ask discard clears only its own card.
    const linked = withLinkAsk("ccccccc");
    page(linked);
    setLinkAskDraft("Q-HEAD", "Drop the note");
    setLinkAskDraft("Q-OTHER", "Keep the other note");
    expect(linkAskDraft("Q-HEAD")).toBe("Drop the note");
    expect(linkAskDraft("Q-OTHER")).toBe("Keep the other note");
    setLinkAskDraft("Q-HEAD", null);
    expect(linkAskDraft("Q-HEAD")).toBe("");
    expect(linkAskDraft("Q-OTHER")).toBe("Keep the other note");
  });

  test("storage failure falls back to memory for drafts and discard", () => {
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("storage blocked");
      },
    });
    const snapshot = withQuestion({ id: "Q-MEMORY" });
    expect(() => page(snapshot)).not.toThrow();
    setQuestionAnswerDraft("Q-MEMORY", "Kept in memory");
    expect(page(withQuestion({ id: "Q-MEMORY" }))).toContain("Kept in memory");
    setQuestionAnswerDraft("Q-MEMORY", null);
    expect(page(withQuestion({ id: "Q-MEMORY" }))).not.toContain("Kept in memory");
  });

  test("an answered question's draft is invalidated when the item loads without it", () => {
    const asked = withQuestion({ id: "Q-ANSWERED" });
    page(asked);
    setQuestionAnswerDraft("Q-ANSWERED", "Not sent");
    const answered = withQuestion({ id: "Q-NEXT" });
    const after = page(answered);
    expect(after).not.toContain(">Not sent</textarea>");
    expect((globalThis.sessionStorage as unknown as { raw: () => string }).raw()).not.toContain(
      "Not sent",
    );
    // Going back to a page still asking the old question does not bring it back into the field.
    expect(page(withQuestion({ id: "Q-ANSWERED" }))).not.toContain(">Not sent</textarea>");
  });

  test("the new work brief restores across mounts, keeps files and tokens out, and discards", async () => {
    const window = new Window({ url: "http://127.0.0.1:8787/dashboard/issues" });
    const GLOBALS = [
      "window",
      "document",
      "location",
      "Element",
      "HTMLElement",
      "Event",
      "FormData",
    ] as const;
    const saved = new Map<string, unknown>();
    for (const name of GLOBALS) {
      saved.set(name, (globalThis as Record<string, unknown>)[name]);
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    }
    const realFetch = globalThis.fetch;
    let writes = 0;
    globalThis.fetch = (async (_url: URL | string, init?: RequestInit) => {
      if (init?.method === "POST") {
        writes++;
        return Response.json({ error: "Try again" }, { status: 503 });
      }
      return Response.json({ canStart: true, repositories: ["acme/web"], modes: ["code"] });
    }) as unknown as typeof fetch;
    try {
      document.body.innerHTML = `<div id="new-work" hidden></div>`;
      const root = document.getElementById("new-work")!;
      const form = createNewWork(async () => {});
      form.mount(root, "http://127.0.0.1:8787", "live");
      while (root.querySelector("form") === null)
        await new Promise((resolve) => setTimeout(resolve, 0));
      const set = (name: string, value: string) => {
        const field = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(
          `[name="${name}"]`,
        )!;
        field.value = value;
        field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
      };
      set("title", "Sort widgets");
      set("brief", "Add a colour sort.");
      set("acceptanceCriteria", "Sorts are stable.");
      set("proposedPriority", "high");
      const file = new File(["secret"], "private.pdf", { type: "application/pdf" });
      const fileInput = root.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
      fileInput.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
      const raw = (globalThis.sessionStorage as unknown as { raw: () => string }).raw();
      expect(raw).toContain("Sort widgets");
      expect(raw).not.toContain("private.pdf");
      expect(raw).not.toContain("token");

      // A fresh client mount restores the brief, and a failed start keeps it.
      await unmountReactRoots();
      root.remove();
      document.body.innerHTML = `<div id="new-work" hidden></div>`;
      const nextRoot = document.getElementById("new-work")!;
      const restored = createNewWork(async () => {});
      restored.mount(nextRoot, "http://127.0.0.1:8787", "live");
      while (nextRoot.querySelector("form") === null)
        await new Promise((resolve) => setTimeout(resolve, 0));
      expect(nextRoot.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe(
        "Sort widgets",
      );
      expect(nextRoot.querySelector<HTMLTextAreaElement>('[name="brief"]')!.value).toBe(
        "Add a colour sort.",
      );
      expect(
        nextRoot.querySelector<HTMLTextAreaElement>('[name="acceptanceCriteria"]')!.value,
      ).toBe("Sorts are stable.");
      expect(nextRoot.querySelector<HTMLSelectElement>('[name="proposedPriority"]')!.value).toBe(
        "high",
      );
      expect(writes).toBe(0);
      nextRoot
        .querySelector("form")!
        .dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(nextRoot.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe(
        "Sort widgets",
      );

      // Discard clears the draft and the fields without starting work.
      const discard = nextRoot.querySelector<HTMLButtonElement>("[data-new-work-discard]")!;
      expect(discard.hidden).toBe(false);
      discard.click();
      expect(nextRoot.querySelector<HTMLInputElement>('[name="title"]')!.value).toBe("");
      expect((globalThis.sessionStorage as unknown as { raw: () => string }).raw()).not.toContain(
        "Sort widgets",
      );
    } finally {
      await unmountReactRoots();
      globalThis.fetch = realFetch;
      for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
      await window.happyDOM.close();
    }
  });
});
