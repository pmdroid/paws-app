import { expect, test } from "bun:test";
import { model, openRouter } from "./router";

test("the proof limits review tools independently and leaves the verdict to Codex", async () => {
  const bodies: unknown[] = [];
  const upstream = Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/key") return Response.json({ data: { usage: 0 } });
      if (path === "/api/v1/models")
        return Response.json({
          data: [
            {
              id: model,
              supported_parameters: ["tools"],
              pricing: { prompt: "0", completion: "0" },
            },
          ],
        });
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ result: "review pending" });
    },
    { preconnect: fetch.preconnect },
  );
  const relay = await openRouter("fixture", undefined, upstream);
  const review = {
    model,
    tools: [{ type: "function", name: "shell" }],
    tool_choice: "auto",
    parallel_tool_calls: true,
    max_output_tokens: 1024,
  };
  try {
    for (let i = 0; i < 8; i++) {
      const response = await fetch(relay.url + "/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer " + relay.token },
        body: JSON.stringify(review),
      });
      expect(await response.json()).toEqual({ result: "review pending" });
      expect(bodies[i]).toEqual(i < 6 ? review : { model, tools: [], max_output_tokens: 1024 });
    }
    const read = { model, tools: [{ name: "Read" }] };
    const response = await fetch(relay.url + "/v1/messages", {
      method: "POST",
      headers: { "x-api-key": relay.token },
      body: JSON.stringify(read),
    });
    await response.body?.cancel();
    expect(bodies.at(-1)).toEqual(read);
  } finally {
    const receipt = await relay.close();
    expect(receipt.observedRequests).toEqual({ messages: model, responses: model });
    expect(receipt.spent).toBe(0);
  }
});
