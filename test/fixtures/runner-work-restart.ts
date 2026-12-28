import { openStoreWithAgents } from "../agent-facts";
import { createRunnerWork } from "../../src/runner-work";

const [url, runnerId, at] = process.argv.slice(2);
const { store, close } = await openStoreWithAgents({ url: url!, pgliteDir: "" });
try {
  const work = createRunnerWork({
    store,
    eventKey: Buffer.alloc(32, 7),
    now: () => Number(at),
  });
  console.log(
    JSON.stringify({
      commands: (await work.commands(runnerId!)).map((value) => value.payload.id),
    }),
  );
} finally {
  await close();
}
