import { chmodSync, closeSync, constants, fstatSync, openSync, opendirSync } from "node:fs";
import { journal } from "../journal";
import { RUNNER_ACCOUNT_HOMES } from "./accounts";

const PATH_ONLY = 0o10000000;
const MAX_DEPTH = 4;
const MAX_ENTRIES = 10_000;

export function repairRunnerOwnedAgentFiles(home: string, runnerUid: number): void {
  let entries = 0;
  let depthLimited = false;
  let entryLimited = false;
  let failures = 0;

  function visit(path: string, depth: number): void {
    try {
      const fd = openSync(path, PATH_ONLY | constants.O_NOFOLLOW);
      try {
        const info = fstatSync(fd);
        const pinned = `/proc/self/fd/${fd}`;
        const directory = info.isDirectory();
        if (
          depth > 0 &&
          info.uid === runnerUid &&
          (directory || (info.isFile() && info.nlink === 1))
        ) {
          const access = directory ? 0o050 : 0o040;
          if ((info.mode & access) !== access) chmodSync(pinned, (info.mode & 0o7777) | access);
        }
        if (!directory) return;
        const children = opendirSync(pinned);
        try {
          for (let child = children.readSync(); child; child = children.readSync()) {
            if (child.name === RUNNER_ACCOUNT_HOMES) continue;
            if (depth === MAX_DEPTH) {
              depthLimited = true;
              break;
            }
            if (entries === MAX_ENTRIES) {
              entryLimited = true;
              break;
            }
            entries++;
            visit(`${pinned}/${child.name}`, depth + 1);
            if (entryLimited) break;
          }
        } finally {
          children.closeSync();
        }
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EACCES") failures++;
    }
  }

  visit(home, 0);
  if (depthLimited || entryLimited)
    journal(
      `runner_agent_home_repair_limit entries=${entries} depth_limit=${depthLimited} entry_limit=${entryLimited}`,
    );
  if (failures) journal(`runner_agent_home_repair_failed entries=${failures}`);
}
