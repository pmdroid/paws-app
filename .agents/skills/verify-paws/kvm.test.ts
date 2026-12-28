import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveClients } from "./kvm";

test("the unprivileged KVM user can run both clients staged by a private installer", () => {
  const root = mkdtempSync(join(tmpdir(), "paws-client-archive-"));
  const clients = ["claude-program", "codex-program"];
  try {
    for (const client of clients) {
      const dir = join(root, client, "node_modules");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "program"), "client", { mode: 0o700 });
      writeFileSync(join(dir, "data"), "package", { mode: 0o600 });
      writeFileSync(join(root, client, ".env"), "private");
    }
    const file = join(root, "clients.tar");
    archiveClients(root, file);
    const guest = join(root, "guest");
    mkdirSync(guest);
    execFileSync("tar", ["--same-permissions", "-xf", file, "-C", guest]);
    for (const client of clients) {
      expect(readdirSync(join(guest, client))).toEqual(["node_modules"]);
      const dir = join(guest, client, "node_modules");
      expect(statSync(dir).mode & 0o007).toBe(0o005);
      expect(statSync(join(dir, "program")).mode & 0o007).toBe(0o005);
      expect(statSync(join(dir, "data")).mode & 0o007).toBe(0o004);
      expect(statSync(join(root, client, "node_modules")).mode & 0o007).toBe(0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
