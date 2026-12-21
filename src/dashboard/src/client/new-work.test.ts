import { describe, expect, test } from "bun:test";
import {
  createNewWorkSubmit,
  NEW_WORK_API_PATH,
  parseNewWorkOptions,
  renderNewWork,
  type NewWorkFields,
  type NewWorkSend,
} from "./new-work";

const fields: NewWorkFields = {
  title: "Sort widgets",
  brief: "Add a colour sort.",
  acceptanceCriteria: "",
  repository: "acme/widgets",
  mode: "code",
};

type Sent = { path: string; init: RequestInit };

function stubFetch(answers: (() => Promise<Response>)[]) {
  const sent: Sent[] = [];
  const send: NewWorkSend = (path, init) => {
    sent.push({ path, init });
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    return next();
  };
  return { sent, send };
}

const json = (body: unknown, status: number) => async () => Response.json(body, { status });

describe("New work form", () => {
  test("is offered only to a person who may start work", () => {
    expect(parseNewWorkOptions({ canStart: false, repositories: ["a/b"], modes: [] })).toBeNull();
    expect(parseNewWorkOptions(null)).toBeNull();
    expect(
      parseNewWorkOptions({ canStart: true, repositories: ["acme/widgets"], modes: ["code"] }),
    ).toEqual({ repositories: ["acme/widgets"], modes: ["code"] });
  });

  test("lists every repository with Choose later first, and escapes names", () => {
    const html = renderNewWork({
      repositories: ["acme/<b>gadgets", "acme/widgets"],
      modes: ["code", "plan"],
    });
    expect(html).toContain('<option value="" selected>Choose later</option>');
    expect(html).toContain("acme/&lt;b&gt;gadgets");
    expect(html).not.toContain("<b>gadgets");
    expect(html).toContain('<option value="code" selected>');
    expect(html).toContain("Write a plan");
  });

  test("preselects the only repository", () => {
    const html = renderNewWork({ repositories: ["acme/widgets"], modes: ["code"] });
    expect(html).toContain('<option value="">Choose later</option>');
    expect(html).toContain('<option selected value="acme/widgets">');
  });

  test("a double submit sends one request with the CSRF header and the client token", async () => {
    let finish: (response: Response) => void = () => undefined;
    const { sent, send } = stubFetch([
      () => new Promise<Response>((resolve) => (finish = resolve)),
    ]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf-1",
      () => "token-1",
    );
    const first = submit(fields);
    const second = submit(fields);
    finish(Response.json({ itemId: "01J", key: "PAWS-1", created: true }, { status: 201 }));
    expect(await first).toEqual({ ok: true, key: "PAWS-1" });
    expect(await second).toEqual({ ok: true, key: "PAWS-1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe(NEW_WORK_API_PATH);
    expect((sent[0]!.init.headers as Record<string, string>)["x-paws-csrf"]).toBe("csrf-1");
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      clientToken: "token-1",
      title: "Sort widgets",
      brief: "Add a colour sort.",
      acceptanceCriteria: null,
      repository: "acme/widgets",
      mode: "code",
    });
  });

  test("a retry after a refusal keeps the token, and the next work gets a new one", async () => {
    const tokens = ["token-1", "token-2"];
    const { sent, send } = stubFetch([
      json({ error: "Add a <b>title</b>." }, 400),
      json({ itemId: "01J", key: "PAWS-1", created: true }, 201),
      json({ itemId: "01K", key: "PAWS-2", created: true }, 201),
    ]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf",
      () => tokens.shift()!,
    );
    expect(await submit(fields)).toEqual({ ok: false, error: "Add a <b>title</b>." });
    expect(await submit(fields)).toEqual({ ok: true, key: "PAWS-1" });
    expect(await submit({ ...fields, repository: "" })).toEqual({ ok: true, key: "PAWS-2" });
    const bodies = sent.map((entry) => JSON.parse(entry.init.body as string));
    expect(bodies.map((body) => body.clientToken)).toEqual(["token-1", "token-1", "token-2"]);
    expect(bodies[2].repository).toBeNull();
  });

  test("a network error says Paws could not be reached", async () => {
    const { send } = stubFetch([() => Promise.reject(new Error("offline"))]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf",
      () => "token",
    );
    expect(await submit(fields)).toEqual({ ok: false, error: "Could not reach Paws. Try again." });
  });

  test("attached files go as a multipart form with the fields in work", async () => {
    const { sent, send } = stubFetch([json({ itemId: "01J", key: "PAWS-1", created: true }, 201)]);
    const submit = createNewWorkSubmit(
      send,
      () => "csrf",
      () => "token-1",
    );
    const file = new File(["# Q3"], "report.md", { type: "text/markdown" });
    expect(await submit({ ...fields, files: [file] })).toEqual({ ok: true, key: "PAWS-1" });
    const init = sent[0]!.init;
    expect(init.headers as Record<string, string>).toEqual({ "x-paws-csrf": "csrf" });
    const body = init.body as FormData;
    expect(JSON.parse(body.get("work") as string)).toMatchObject({
      clientToken: "token-1",
      title: "Sort widgets",
    });
    const sentFile = body.get("file") as File;
    expect(sentFile.name).toBe("report.md");
    expect(await sentFile.text()).toBe("# Q3");
  });

  test("offers a file field that takes several files", () => {
    const html = renderNewWork({ repositories: [], modes: ["code"] });
    expect(html).toContain('<input type="file" name="file" multiple');
  });
});
