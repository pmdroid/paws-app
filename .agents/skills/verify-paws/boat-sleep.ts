import { runnerSleepLeftovers } from "../../../src/runner-cli";
import { readdirSync } from "node:fs";
const homes = readdirSync("/dev/shm").filter((x) => x.startsWith("paws-standalone-"));
if (homes.length !== 1) throw Error("Missing issue VM memory store");
const root = "/dev/shm/" + homes[0];
if (runnerSleepLeftovers(root + "/agent", root + "/sign-ins", true).length)
  throw Error("Sign-ins remain");
