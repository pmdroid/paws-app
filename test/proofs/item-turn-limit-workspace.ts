import * as db from "../../src/db";
import type { Proof } from "./harness";
import repositoryLimit from "./item-turn-limit";

export default {
  ...repositoryLimit,
  covers: ["src/config/item-limits.ts", "src/settings/item-limits.ts"],
  summary:
    "With no limits in paws.yaml and the workspace item_limits turns set to 1, a recovery after the first turn asks a question; Keep going (+1 turn) runs one more turn and the item merges.",
  files: { "widgets.txt": "round 0\n" },
  async run(proof) {
    await proof.store.transaction((q) =>
      db.updateSettingSectionsSteps(q, ["item_limits"], () => ({ item_limits: { turns: 1 } })),
    );
    await repositoryLimit.run(proof);
  },
} satisfies Proof;
