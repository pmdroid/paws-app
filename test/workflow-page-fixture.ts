import type { Db } from "../src/db";
import { createWorkflowsRoute } from "../src/workflows";
import { seedWorkflows, workflowPeopleWorld } from "./workflow-people-world";

export type Person = "admin" | "member";
const json = (response: Response) => response.json() as ReturnType<typeof JSON.parse>;

/* Invariant: The real route, functions and database. Only the parts of the plugin are made up. */
export async function workflowPageFixture({ db, close }: { db: Db; close(): Promise<void> }) {
  await seedWorkflows(db);
  const world = workflowPeopleWorld(db);
  const reads: number[] = [];
  const route = createWorkflowsRoute({
    ...{ store: db, clock: world.clock, own: world.own, contextOf: world.contextOf },
    readNow: async () => void reads.push(world.clock.now()),
  });
  const send = async (person: Person, request: Request, workspaceId = "w") =>
    (await route(request, {
      principal: { workspaceId, userId: person, role: person },
      sessionIds: ["item:one", "item:two"],
    }))!;
  const ask = async (person: Person, method: string, path = "", body?: unknown) => {
    const response = await send(
      person,
      new Request(`https://paws.example.test/api/workflows${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { "content-type": "application/json" },
            }),
      }),
    );
    return { status: response.status, body: await json(response) };
  };
  return { ...world, close, reads, send, ask };
}
export type WorkflowPageFixture = Awaited<ReturnType<typeof workflowPageFixture>>;
