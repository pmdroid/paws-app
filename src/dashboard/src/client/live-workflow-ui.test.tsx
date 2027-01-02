import { afterEach, expect, test } from "bun:test";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { readWorkflowFiles } from "../../../../src/workflows/reading";
import { tempStore } from "../../../../test/pglite";
import { seed } from "../../../../test/pglite-fixtures";
import { waitFor } from "../../../../test/wait-for";
import {
  workflowPageFixture,
  type Person,
  type WorkflowPageFixture,
} from "../../../../test/workflow-page-fixture";
import { FLOW, FOUND, LOOKS, PLAN } from "../../../../test/workflow-people-world";
import { openPage } from "./page-ui";
import { matchRoute } from "./route";
import { Navigation } from "./shell";
import { WorkflowRun, WorkflowsPage } from "./workflows-page";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture() {
  const at = await workflowPageFixture(await tempStore());
  cleanups.push(at.close);
  return at;
}
const connect = (at: WorkflowPageFixture, ...repositories: string[]) =>
  seed(at.db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values(
        repositories.map((repository) => ({ ...{ workspaceId: "w", repository }, teamId: "team" })),
      ),
  );
async function show(at: WorkflowPageFixture, address: string, person: Person = "member") {
  const ui = await openPage({
    ...{ send: at.send, person, address },
    page: ({ pathname, search }, go) => {
      const route = matchRoute(pathname);
      if (route?.view === "workflowRun") return <WorkflowRun key={route.id} id={route.id} />;
      if (route?.view !== "workflows") return null;
      const tab = route.tab ?? "runs";
      return <WorkflowsPage {...{ tab, search }} admin={person === "admin"} show={go} />;
    },
  });
  cleanups.push(ui.close);
  return ui;
}
const asked = async (at: WorkflowPageFixture, key = "41") => {
  const id = await at.begin(key);
  await at.end(id, "search", { gives: FOUND });
  await at.end(id, "plan", { gives: PLAN });
  return id;
};
const read = (at: WorkflowPageFixture, files: Record<string, string>, commit: string) =>
  readWorkflowFiles(
    ...([at.db, "w", at.kit] as const),
    async () => ({
      ...{ ok: true, commit },
      files: Object.entries(files).map(([name, text]) => ({
        ...{ path: `.paws/workflows/${name}.yaml`, object: `${name}-${commit}`, text },
      })),
    }),
    at.clock.now(),
  );

test("an empty page says what to do first, and an admin chooses the repository", async () => {
  const at = await fixture();
  await connect(at, "acme/app");
  await at.ask("admin", "PUT", "/source", { repository: null });
  const member = await show(at, "/workflows");
  await member.shows("First choose where your workflows live");
  expect(member.text()).toContain("An admin chooses the repository.");
  expect(member.named("Settings")).toBeUndefined();
  await cleanups.pop()!();
  const ui = await show(at, "/workflows", "admin");
  await ui.click("Choose the repository");
  await ui.shows("Whoever can change them decides what Paws does by itself.");
  await ui.enter("Repository", "acme/app");
  await ui.shows("Paws reads the files from acme/app now.");
  expect(at.reads).toHaveLength(1);
  await ui.click("Runs");
  await ui.shows("Put a file into .paws/workflows/ on the main branch of acme/app.");
});

test("the files show their triggers, their problems and the commit, and are read again", async () => {
  const at = await fixture();
  await read(at, { default: FLOW, "support/b": FLOW, "support/a": FLOW }, "aaaaaaaa1");
  await read(at, { default: FLOW, "support/b": "title: [", "support/a": FLOW }, "bbbbbbbb2");
  const ui = await show(at, "/workflows/files");
  await ui.shows("Until it is right, Paws uses the last version that was.");
  expect(ui.all(".wf-file h3").map((one) => one.textContent)).toEqual([
    ...["default.yaml", "Triage tickets", "Triage tickets"],
  ]);
  expect(ui.all(".wf-file")[0]!.textContent).toContain(".paws/workflows/default.yaml");
  expect(ui.text()).toContain("Starts with: A ticket");
  expect(ui.text()).toContain("From acme/app, commit bbbbbbb");
  await ui.click("Read again");
  await ui.shows("Paws reads the files now.");
  expect(at.reads).toHaveLength(1);
});

test("the runs show what waits, filter, and open", async () => {
  const at = await fixture();
  // Why: The work of the fixture has runs of its own, which this list would show too.
  await seed(at.db, (q) => q.orm.delete(q.t.workflowRun));
  const id = await asked(at);
  await at.begin("42", { gives: { title: "Search is slow" } });
  const ui = await show(at, "/workflows");
  await ui.shows("Search is slow");
  const rows = () => ui.all(".wf-row").map((row) => row.textContent);
  expect(rows()[0]).toContain("Waits for you");
  expect(rows()).toHaveLength(2);
  await ui.enter("State", "running");
  await waitFor(() => rows().length === 1, { what: "the running one alone" });
  expect(ui.address()).toBe("/workflows?state=running");
  await ui.enter("State", "stopped");
  await ui.shows("No run fits this filter.");
  await ui.enter("State", "waiting");
  await waitFor(() => rows().length === 1, { what: "the waiting one" });
  ui.all(".wf-row a")[0]!.click();
  await ui.shows(PLAN.notes);
  expect(ui.address()).toBe(`/workflows/runs/${id}`);
});

test("a person changes the plan, says what it belongs to and saves it", async () => {
  const at = await fixture();
  const id = await asked(at);
  const ui = await show(at, `/workflows/runs/${id}`);
  await ui.shows("Save for later");
  expect(ui.labelled("Title").value).toBe(PLAN.title);
  expect(
    [...ui.labelled("Repository").querySelectorAll("option")].map((one) => one.textContent),
  ).toEqual(["Choose a value", "acme/app", "acme/web"]);
  expect(ui.text()).toContain("One more line is about work that you can't see.");
  await ui.enter("Title", "Fix the payment");
  await ui.enter("Repository", "1");
  ui.all(".wf-belongs input")[1]!.click();
  await ui.click("Save for later");
  await ui.shows("Saved.");
  const { ask } = (await at.run(id)).steps;
  expect(ask).toMatchObject({ state: "done" });
  expect(ui.net.calls.at(-1)!.body).toMatchObject({
    ...{ do: "press", choice: "later", belongsTo: "0.0" },
    value: { title: "Fix the payment", repository: "acme/web", problem: PLAN.problem },
  });
  expect(ui.text()).toContain("Chose “Save for later”");
});

test("a press on an old page saves nothing, and an own text isn't lost by a newer one", async () => {
  const at = await fixture();
  const id = await asked(at);
  const ui = await show(at, `/workflows/runs/${id}`);
  await ui.shows("Save for later");
  await ui.enter("Title", "My own title");
  const { body: page } = await at.ask("admin", "GET", `/runs/${id}`);
  await at.ask("admin", "POST", `/runs/${id}`, { do: "again", seen: page.revision, step: "ask" });
  await at.end(id, "plan", { gives: { ...PLAN, title: "The second plan" } });
  await ui.click("Save for later");
  await ui.shows("This changed in the meantime, so nothing was saved.");
  await ui.shows("There is a newer text, and you changed the older one.");
  expect(ui.labelled("Title").value).toBe("My own title");
  expect(ui.named("Save for later")!.hasAttribute("disabled")).toBe(true);
  await ui.click("Show the newer text");
  expect(ui.labelled("Title").value).toBe("The second plan");
  await ui.click("Dismiss");
  await ui.shows("Chose “Dismiss”");
  expect((await at.run(id)).state).toBe("done");
});

test("a reload that breaks keeps what a person typed, and a lost access doesn't", async () => {
  const at = await fixture();
  const id = await asked(at);
  const ui = await show(at, `/workflows/runs/${id}`);
  await ui.shows("Save for later");
  await ui.enter("Title", "My own title");
  const answer = (status: number, error: string) => {
    ui.net.answered = async () => Response.json({ error }, { status });
    ui.window.document.dispatchEvent(new ui.window.Event("visibilitychange"));
  };
  answer(500, "Paws has a problem.");
  await ui.shows("Paws has a problem. What you see can be old.");
  expect(ui.labelled("Title").value).toBe("My own title");
  answer(404, "This run is gone.");
  await ui.shows("This isn't here");
});

test("the helper plans again with a hint, and a person writes the plan when it can't", async () => {
  const at = await fixture();
  const id = await asked(at);
  const ui = await show(at, `/workflows/runs/${id}`);
  await ui.click("Plan again");
  await ui.enter("What should be different?", "Look at the app first.");
  await ui.click("Plan again", ".wf-choices form");
  await ui.shows("Your hint: Look at the app first.");
  await at.end(id, "plan", { state: "failed", reason: "The helper is off." });
  await cleanups.pop()!();
  const later = await show(at, `/workflows/runs/${id}`);
  await later.shows("The helper is off.");
  expect(later.named("Retry")).toBeDefined();
  await later.click("Write it yourself");
  await later.enter("Title", "Written by hand");
  await later.click("Save this text");
  await later.shows("Dismiss");
  expect(later.labelled("Title").value).toBe("Written by hand");
});

test("a person starts the machine, reads what it ran, and ends an unclear step", async () => {
  const at = await fixture();
  const id = await at.begin("1", { flow: LOOKS });
  const ui = await show(at, `/workflows/runs/${id}`);
  await ui.shows("for up to 60 minutes");
  await ui.click("Start the virtual machine");
  await ui.shows("Waiting to start");
  await at.end(id, "look", { gives: null }, { answer: {}, commands: ["bun test"], commit: "abc" });
  await at.end(id, "words", { gives: { title: "Hello", text: "We fix it." } });
  const { body: page } = await at.ask("member", "GET", `/runs/${id}`);
  await at.ask("member", "POST", `/runs/${id}`, {
    ...{ do: "press", seen: page.revision, step: "ask", choice: "send" },
  });
  await at.end(id, "tell", { state: "unclear", reason: "No answer came." });
  await cleanups.pop()!();
  const later = await show(at, `/workflows/runs/${id}`);
  await later.shows("Nobody knows how it ended");
  expect(later.text()).toContain("bun test");
  await later.click("It worked");
  await later.enter("Text", "Sent by hand.");
  await later.click("It worked", ".wf-form");
  await later.shows("The workflow goes on.");
  expect((await at.run(id)).state).toBe("done");
});

test("stopping asks once, and a run of another team isn't here", async () => {
  const at = await fixture();
  const id = await asked(at);
  const ui = await show(at, `/workflows/runs/${id}`);
  await ui.click("Stop");
  expect((await at.run(id)).state).not.toBe("stopped");
  await ui.click("Stop it");
  await ui.shows("The workflow is stopped.");
  expect(ui.named("Stop")).toBeUndefined();
  await cleanups.pop()!();
  const hidden = await at.begin("1", { team: "ops" });
  await (await show(at, `/workflows/runs/${hidden}`)).shows("This isn't here");
});

test("an admin adds a team, changes its machines and removes it", async () => {
  const at = await fixture();
  await connect(at, "acme/app", "acme/web");
  const ui = await show(at, "/workflows/settings", "admin");
  await ui.click("Add a team");
  await ui.enter("Name", "Web Team");
  await ui.click("Save team");
  await ui.shows("A team's name is also its folder.");
  await ui.enter("Name", "web");
  const choice = (label: string) =>
    ui.all(".ds-choice").find((one) => one.textContent!.startsWith(label))!;
  choice("Mia").querySelector("input")!.click();
  choice("acme/web").querySelector("input")!.click();
  await ui.click("Save team");
  await ui.shows("The team web is saved.");
  expect(ui.text()).toContain("1 person · 1 repository · virtual machines: off");
  await ui.click("Change web");
  choice("Automatic").querySelector("input")!.click();
  await ui.click("Save team");
  await ui.shows("virtual machines: automatic (set by ");
  await ui.click("Change web");
  await ui.click("Remove team");
  await ui.click("Remove web");
  await ui.shows("The team web is removed.");
  const { body } = await at.ask("admin", "GET", "/settings");
  expect(body.teams.map(({ name }: { name: string }) => name)).toEqual(["ops", "support"]);
});

test("the menu counts what waits, also on the page of a run", async () => {
  const at = await fixture();
  const ui = await openPage<Person>({
    ...{ send: at.send, person: "member", address: "/" },
    page: () => null,
  });
  cleanups.push(ui.close);
  const element = ui.window.document.body.appendChild(ui.window.document.createElement("div"));
  const root = createRoot(element as unknown as HTMLElement);
  root.render(
    <MemoryRouter>
      <Navigation route={{ view: "workflowRun", id: "r" }} counts={{ workflows: 2 }} />
    </MemoryRouter>,
  );
  await ui.shows("Workflows");
  const link = ui.all("a").find((one) => one.textContent!.startsWith("Workflows"))!;
  expect(link.getAttribute("aria-current")).toBe("page");
  expect(link.querySelector("[data-attention]")!.getAttribute("aria-label")).toBe("2 waiting");
  root.unmount();
});
