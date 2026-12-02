import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { journalCaught } from "../journal";
import { RunnerPackageStatusSchema } from "../runner-protocol";

function readPackageFile(path: string) {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > 262_144) throw new Error("Invalid runner package file");
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
}

export function readPackageStatus(root: string) {
  try {
    const content = readPackageFile(join(root, "package-status.json"));
    return content === undefined ? undefined : RunnerPackageStatusSchema.parse(JSON.parse(content));
  } catch (error) {
    journalCaught(error, "daemon.heartbeat.readPackageStatus", null);
  }
}

export function writePackageRequests(root: string, packages: string[]) {
  const path = join(root, "package-requests.json");
  const content = JSON.stringify(packages);
  const temporary = join(root, `.package-requests-${randomUUID()}`);
  try {
    if (readPackageFile(path) === content) return;
    const descriptor = openSync(temporary, "wx", 0o600);
    try {
      try {
        writeFileSync(descriptor, content);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  } catch (error) {
    journalCaught(error, "daemon.heartbeat.writePackageRequests", null);
  }
}
