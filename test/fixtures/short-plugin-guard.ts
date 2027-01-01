import { plugin } from "bun";

const TICK = "const TICK_MS = 1_000;";

/* Why: Paws itself stays as it is, only the guard's seconds are shorter, so a test doesn't wait for 30 real ones. */
plugin({
  name: "short-plugin-guard",
  setup(build) {
    build.onLoad({ filter: /src\/plugin-guard\/guard\.ts$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      if (!source.includes(TICK)) throw new Error("The guard has no such tick any more.");
      return { contents: source.replace(TICK, "const TICK_MS = 150;"), loader: "ts" };
    });
  },
});
