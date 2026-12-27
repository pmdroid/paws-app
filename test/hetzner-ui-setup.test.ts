import { expect, test } from "bun:test";
import { inspectHetznerServerType } from "../packages/plugin-hetzner/src/plugin";
import { runnerPackageSha256 } from "../src/provisioning";

const serverType = {
  name: "cpx31",
  cores: 4,
  memory: 8,
  disk: 160,
  architecture: "x86",
  prices: [{ location: "fsn1" }, { location: "nbg1" }],
};

function hetzner(status: number, body: unknown) {
  const paths: string[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://api.hetzner.cloud");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-token");
    paths.push(parsed.pathname + parsed.search);
    return Response.json(body, { status });
  };
  return { paths, options: { readToken: () => "fixture-token", fetch } };
}

test("the dashboard reads the VM shape and architecture of a server type from Hetzner", async () => {
  const ok = hetzner(200, { server_types: [serverType] });
  expect(await inspectHetznerServerType(ok.options, "cpx31", "fsn1")).toEqual({
    size: { vcpus: 4, memoryGb: 8, diskGb: 160 },
    architecture: "amd64",
  });
  expect(ok.paths).toEqual(["/v1/server_types?name=cpx31"]);
  const arm = hetzner(200, {
    server_types: [{ ...serverType, name: "cax21", architecture: "arm" }],
  });
  expect((await inspectHetznerServerType(arm.options, "cax21", "nbg1")).architecture).toBe("arm64");
});

test("an unknown server type, a missing location and a refused token are told apart", async () => {
  await expect(
    inspectHetznerServerType(hetzner(200, { server_types: [] }).options, "cpx99", "fsn1"),
  ).rejects.toMatchObject({ code: "missing", message: "Hetzner has no server type cpx99." });
  await expect(
    inspectHetznerServerType(hetzner(200, { server_types: [serverType] }).options, "cpx31", "ash"),
  ).rejects.toMatchObject({ code: "missing", message: "Hetzner does not offer cpx31 in ash." });
  await expect(
    inspectHetznerServerType(hetzner(401, { error: {} }).options, "cpx31", "fsn1"),
  ).rejects.toMatchObject({ code: "unauthorized" });
  await expect(
    inspectHetznerServerType(hetzner(200, {}).options, "Bad Type", "fsn1"),
  ).rejects.toMatchObject({ code: "invalid_config" });
});

test("the runner package checksum comes from the file the release publishes beside it", async () => {
  const digest = "c".repeat(64);
  const urls: string[] = [];
  const release =
    (text: string, status = 200) =>
    async (url: string) => {
      urls.push(url);
      return new Response(text, { status });
    };
  expect(
    await runnerPackageSha256(
      "1.2.3",
      "arm64",
      release(`${digest}  paws-runner_1.2.3_arm64.deb\n`),
    ),
  ).toBe(digest);
  expect(urls).toEqual([
    "https://github.com/pmdroid/paws-app/releases/download/v1.2.3/paws-runner_1.2.3_arm64.deb.sha256",
  ]);
  expect(
    await runnerPackageSha256("1.2.3", "amd64", release(`${digest}  paws-runner_1.2.3_arm64.deb`)),
  ).toBeNull();
  expect(await runnerPackageSha256("1.2.3", "amd64", release("missing", 404))).toBeNull();
  expect(await runnerPackageSha256("latest", "amd64", release(digest))).toBeNull();
});
