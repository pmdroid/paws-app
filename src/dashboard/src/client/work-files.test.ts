import { describe, expect, test } from "bun:test";
import { fullStatusFixture, issueResource } from "../../test/fixtures";
import {
  standaloneWork,
  parseWorkFiles,
  renderWorkFiles,
  sendWorkFiles,
  WORK_FILES_API_PATH,
} from "./work-files";

const answer = (canAdd: boolean) => ({
  itemId: "01J",
  canAdd,
  reason: canAdd
    ? null
    : "Only the person who started this work and workspace admins can add files to it.",
  limits: { maxFileBytes: 10485760, maxFiles: 10, maxBytes: 15728640, types: "Pictures and text" },
  inputs: [
    {
      id: "01A",
      filename: "<b>report</b>.md",
      mediaType: "text/markdown",
      sizeBytes: 2048,
      source: "person",
      addedByName: "Ada",
      createdAt: 1,
      url: `${WORK_FILES_API_PATH}/01A`,
    },
  ],
  outputs: [
    {
      id: "01B",
      filename: "summary.pdf",
      mediaType: "application/pdf",
      sizeBytes: 3 * 1024 * 1024,
      source: "agent",
      addedByName: null,
      createdAt: 2,
      url: `${WORK_FILES_API_PATH}/01B`,
    },
    { id: "01C", filename: "evil", url: "https://elsewhere.test/x" },
  ],
});

describe("work item files", () => {
  test("lists attached and made files with download links, and escapes names", () => {
    const html = renderWorkFiles(parseWorkFiles(answer(true))!, true);
    expect(html).toContain('<h2 id="issue-files-heading">Files</h2>');
    expect(html).toContain(
      `href="${WORK_FILES_API_PATH}/01A" download="&lt;b&gt;report&lt;/b&gt;.md"`,
    );
    expect(html).not.toContain("<b>report");
    expect(html).toContain("added by Ada");
    expect(html).toContain("summary.pdf");
    expect(html).toContain("3.0 MB · made by the agent");
    expect(html).not.toContain("elsewhere.test");
    expect(html).toContain('<input type="file" name="file" multiple');
    expect(html).toContain("Up to 10 files, 10 MiB each and 15 MiB in all");
  });

  test("only standalone Paws work offers a picker, even when the API permits uploads", () => {
    const detail = issueResource(fullStatusFixture(), "ENG-101");
    const session = { pawsOnly: true, mirrorQuestions: false, activities: [], questions: [] };
    delete detail.issue.source;
    expect(standaloneWork({ issue: detail.issue, session })).toBe(true);
    expect(standaloneWork({ issue: detail.issue })).toBe(false);
    expect(standaloneWork({ issue: detail.issue, session: { ...session, pawsOnly: false } })).toBe(
      false,
    );
    expect(
      standaloneWork({ issue: detail.issue, session: { ...session, tracker: "Linear" } }),
    ).toBe(false);
    detail.issue.source = { label: "Linear", url: null };
    const standalone = standaloneWork({ issue: detail.issue, session });
    expect(standalone).toBe(false);
    const files = parseWorkFiles(answer(true))!;
    const html = renderWorkFiles(files, standalone);
    expect(html).toContain("summary.pdf");
    expect(html).toContain("report");
    expect(html).not.toContain("Choose files");
    expect(html).not.toContain('type="file"');
    expect(renderWorkFiles({ ...files, inputs: [], outputs: [] }, standalone)).toBe("");
    expect(renderWorkFiles(parseWorkFiles(answer(false))!, standalone)).not.toContain(
      "data-work-files-reason",
    );
  });

  test("a person who may not add files sees why, and no form", () => {
    const html = renderWorkFiles(parseWorkFiles(answer(false))!, true);
    expect(html).not.toContain("<form");
    expect(html).toContain("Only the person who started this work");
  });

  test("sends files with the CSRF header and shows the answer's refusal", async () => {
    const sent: { path: string; init: RequestInit }[] = [];
    const result = await sendWorkFiles(
      async (path, init) => {
        sent.push({ path, init });
        return Response.json({ error: "notes.html can't be kept." }, { status: 400 });
      },
      "csrf-1",
      "01J",
      [new File(["x"], "notes.html")],
    );
    expect(result).toEqual({ ok: false, error: "notes.html can't be kept." });
    expect(sent[0]!.path).toBe(`${WORK_FILES_API_PATH}?item=01J`);
    expect(sent[0]!.init.headers).toEqual({ "x-paws-csrf": "csrf-1" });
    expect((sent[0]!.init.body as FormData).get("file")).toBeInstanceOf(File);
  });
});
