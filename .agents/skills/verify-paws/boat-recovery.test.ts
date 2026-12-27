import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverBoat } from "./boat-recovery";

const label = "a".repeat(32);
const name = "paws-" + "b".repeat(26);
const mine = { id: "bx_proof", name, labels: { "paws-proof": label } };

for (const scenario of [
  "interrupted",
  "allocated",
  "gone",
  "foreign",
  "renamed",
  "other-id",
  "other-label",
  "inventory-error",
  "delete-error",
  "readback-error",
]) {
  test("Boat controller recovery " + scenario, async () => {
    const evidence = mkdtempSync(join(tmpdir(), "boat-recovery-"));
    let deleted = scenario === "gone";
    let attempts = 0;
    const request = Object.assign(
      async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        const headers = new Headers(init?.headers);
        expect(headers.get("X-Boat-Org")).toBe("personal");
        expect(init?.redirect).toBe("error");
        if (path.endsWith("/sandboxes")) {
          if (scenario === "inventory-error") return new Response(null, { status: 503 });
          const item = scenario === "foreign" ? { ...mine, labels: {} } : mine;
          return Response.json({ sandboxes: deleted ? [] : [item], pageInfo: { hasMore: false } });
        }
        expect(path.endsWith("/sandboxes/bx_proof")).toBe(true);
        if (init?.method === "DELETE") {
          attempts++;
          expect(headers.get("X-Ascii-Confirm-Delete")).toBe(mine.id);
          if (scenario === "delete-error") return new Response(null, { status: 403 });
          deleted = true;
          return new Response(null, { status: 202 });
        }
        if (deleted)
          return new Response(null, { status: scenario === "readback-error" ? 503 : 404 });
        const sandbox = scenario === "renamed" ? { ...mine, name: "different" } : mine;
        return Response.json({ sandbox });
      },
      { preconnect: fetch.preconnect },
    );
    try {
      const sandbox =
        scenario === "allocated" ? "" : scenario === "other-id" ? "bx_other" : mine.id;
      await Bun.write(
        join(evidence, "boat.json"),
        JSON.stringify({ name, label, sandbox, stages: ["create"] }),
      );
      const result = recoverBoat(
        evidence,
        scenario === "other-label" ? "f".repeat(32) : label,
        "fixture",
        request,
      );
      const success = ["interrupted", "allocated", "gone"].includes(scenario);
      if (success) await result;
      else await expect(result).rejects.toThrow();
      expect(attempts).toBe(
        ["interrupted", "allocated", "delete-error", "readback-error"].includes(scenario) ? 1 : 0,
      );
      expect(await Bun.file(join(evidence, "recovery.json")).exists()).toBe(success);
    } finally {
      rmSync(evidence, { recursive: true, force: true });
    }
  });
}
