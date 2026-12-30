import { test } from "bun:test";
import { tempHome } from "./helpers";
import { probeOneSlot } from "./local/runner-one-slot";

test.skipIf(process.platform !== "linux" || process.getuid!() === 0 || process.getgid!() === 0)(
  "a runner starts one job at a time and a cancelled one frees its slot",
  async () => {
    await probeOneSlot(tempHome());
  },
);
