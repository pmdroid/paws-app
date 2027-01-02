import { expect, test } from "bun:test";
import { IssueSourceRateLimit } from "../../../../src/plugins/api";
import {
  createLinearTracker,
  LinearEntityNotFoundError,
  LinearGraphQLError,
  LinearHttpError,
  type LinearClient,
} from ".";

const SOURCE = {
  id: "source",
  identifier: "ACME-7",
  url: "https://linear.app/acme/issue/ACME-7",
  team: { id: "team-acme" },
};
const REQUEST = {
  id: "7a6f1c1e-52a5-4d0a-9d8b-111111111111",
  sourceId: "source",
  title: "Fix the shelf",
  body: "It is crooked.",
  workUrl: "https://paws.example.test/dashboard/issues/work",
};
const CREATED = {
  ...{ kind: "created", externalId: REQUEST.id, key: "ACME-8" },
  url: "https://linear.app/acme/issue/ACME-8",
};

function linear() {
  const issues = new Map<string, Record<string, unknown>>([["source", SOURCE]]);
  const inputs: Record<string, unknown>[] = [];
  /* Why: `before` breaks a call that never reached Linear, and `after` loses an answer. */
  const fail: { read?: Error; before?: Error; after?: Error } = {};
  const client: LinearClient = {
    async query(query, variables) {
      if (query.startsWith("query")) {
        if (fail.read) throw fail.read;
        const issue = issues.get(String(variables!["id"]));
        if (!issue) throw new LinearEntityNotFoundError("Entity not found: Issue");
        return { issue };
      }
      if (fail.before) throw fail.before;
      const input = variables!["input"] as Record<string, unknown>;
      if (issues.has(String(input["id"]))) throw new LinearGraphQLError("id already exists", []);
      inputs.push(input);
      const team = { id: input["teamId"], name: "Team" };
      const issue = { id: input["id"], identifier: "ACME-8", url: CREATED.url, team };
      issues.set(String(input["id"]), issue);
      if (fail.after) throw fail.after;
      return { issueCreate: { success: true, issue } };
    },
  };
  const tracker = createLinearTracker(client);
  return { issues, inputs, fail, create: tracker.createIssue };
}

test("a new issue lands in the original one's team, links back, and belongs to nobody", async () => {
  const { create, inputs } = linear();
  expect(await create(REQUEST)).toMatchObject(CREATED);
  expect(inputs).toEqual([
    {
      id: REQUEST.id,
      teamId: "team-acme",
      title: "Fix the shelf",
      description:
        "It is crooked.\n\nFrom [ACME-7](https://linear.app/acme/issue/ACME-7). [Work in Paws](https://paws.example.test/dashboard/issues/work).",
      assigneeId: null,
      delegateId: null,
    },
  ]);
  await create({ ...REQUEST, id: "another", body: "", workUrl: null });
  expect(inputs[1]!["description"]).toBe("From [ACME-7](https://linear.app/acme/issue/ACME-7).");
});

test("a new issue in a team stands on its own, and a lost answer or a repeat makes no second one", async () => {
  const { create, inputs, fail } = linear();
  const { sourceId: _source, ...request } = { ...REQUEST, place: "team-other" };
  fail.after = new Error("socket closed");
  await expect(create(request)).rejects.toThrow("socket closed");
  fail.after = undefined;
  for (const again of [{ ...request, checkSince: 0 }, request])
    expect(await create(again)).toEqual({
      ...(CREATED as Extract<Awaited<ReturnType<typeof create>>, { kind: "created" }>),
      team: { id: "team-other", name: "Team" },
    });
  expect(inputs).toEqual([
    {
      id: REQUEST.id,
      teamId: "team-other",
      title: "Fix the shelf",
      description:
        "It is crooked.\n\n[Work in Paws](https://paws.example.test/dashboard/issues/work).",
      assigneeId: null,
      delegateId: null,
    },
  ]);
});

test("a lost answer is found by the issue's own id, and nothing is sent twice", async () => {
  const { create, inputs, fail } = linear();
  fail.after = new Error("socket closed");
  await expect(create(REQUEST)).rejects.toThrow("socket closed");
  fail.after = undefined;
  expect(await create({ ...REQUEST, checkSince: 0 })).toMatchObject(CREATED);
  expect(inputs).toHaveLength(1);
  // Why: Even a plain repeat makes no second issue, because Linear knows the id.
  expect(await create(REQUEST)).toMatchObject(CREATED);
  expect(inputs).toHaveLength(1);
});

test("a check sends the issue only when Linear says that it isn't there", async () => {
  const { create, inputs, fail } = linear();
  fail.read = new Error("socket closed");
  await expect(create({ ...REQUEST, checkSince: 0 })).rejects.toThrow("socket closed");
  expect(inputs).toHaveLength(0);
  fail.read = undefined;
  expect(await create({ ...REQUEST, checkSince: 0 })).toMatchObject(CREATED);
  expect(inputs).toHaveLength(1);
});

test("what never reached Linear or was refused there is no lost answer", async () => {
  const { create, issues, inputs, fail } = linear();
  fail.read = new Error("socket closed");
  expect(await create(REQUEST)).toMatchObject({ kind: "refused" });
  fail.read = undefined;
  for (const error of [
    new LinearGraphQLError("no permission", []),
    new LinearHttpError(400, "", new Headers(), 0),
  ]) {
    fail.before = error;
    expect(await create(REQUEST)).toEqual({
      ...{ kind: "refused", reason: "Linear refused the new issue." },
    });
  }
  fail.before = new LinearHttpError(502, "", new Headers(), 0);
  await expect(create(REQUEST)).rejects.toBe(fail.before);
  const limit = new IssueSourceRateLimit(1_000);
  fail.before = limit;
  await expect(create(REQUEST)).rejects.toBe(limit);
  issues.clear();
  expect(await create(REQUEST)).toEqual({
    ...{ kind: "refused", reason: "The original issue is gone in Linear." },
  });
  expect(inputs).toHaveLength(0);
});
