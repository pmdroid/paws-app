import { expect, test } from "bun:test";
import { createNeedsInput } from "./needs-input";

test("viewing an issue acknowledges the exact recent result by item id", async () => {
  const result = {
    itemId: "opaque",
    itemKey: "PAWS-42",
    title: "Export <records>",
    state: "failed" as const,
    endedAt: 1234,
  };
  let seen = false;
  const feed = createNeedsInput(undefined, async (url, init) => {
    if (init.method === "POST") {
      expect(url.pathname).toBe("/api/needs-input/seen");
      expect(url.searchParams.get("itemId")).toBe("opaque");
      expect(url.searchParams.get("endedAt")).toBe("1234");
      expect(new Headers(init.headers).get("x-paws-csrf")).toBe("token");
      seen = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({ count: 0, items: [], results: seen ? [] : [result] });
  });
  const engine = "https://paws.example";
  await feed.refresh(engine);
  expect(feed.current()?.results).toEqual([result]);
  await feed.seen(engine, "opaque", "token");
  expect(feed.current()).toEqual({ count: 0, items: [] });
});
