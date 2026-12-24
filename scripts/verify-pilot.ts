import { runPilot } from "./verifier-pilot/report";
import { launcher, scenarios } from "./verifier-pilot/synthetic";

if (process.argv.length > 2)
  throw new Error("This pilot runs only the built-in synthetic scenarios.");
console.log(JSON.stringify(await runPilot(scenarios, launcher), null, 2));
