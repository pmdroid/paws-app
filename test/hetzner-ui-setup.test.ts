import { expect, test } from "bun:test";
import {
  ECB_RATES_URL,
  ecbUsdPer,
  inspectHetznerServerType,
  readHetznerPrices,
} from "../packages/plugin-hetzner/src/plugin";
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

const pricing = (currency: string) => ({
  pricing: {
    currency,
    vat_rate: "19.00",
    server_types: [
      {
        name: "cpx31",
        prices: [
          { location: "fsn1", price_hourly: { net: "0.0230", gross: "0.0273700000000000" } },
          { location: "ash", price_hourly: { net: "0.0280", gross: "0.0280000000000000" } },
        ],
      },
    ],
    primary_ips: [
      { type: "ipv6", prices: [{ location: "fsn1", price_hourly: { net: "0", gross: "0" } }] },
      {
        type: "ipv4",
        prices: [
          { location: "fsn1", price_hourly: { net: "0.0008", gross: "0.0009520000000000" } },
        ],
      },
    ],
  },
});

test("Hetzner's own price list sets the hourly price, converted to USD when the account bills in EUR", async () => {
  const asked: string[] = [];
  const usdPer = async (currency: string) => {
    asked.push(currency);
    return 1.1;
  };
  const usd = hetzner(200, pricing("USD"));
  expect(await readHetznerPrices(usd.options, "cpx31", "fsn1", usdPer)).toEqual({
    serverHourlyUsdMicros: 27_370,
    primaryIpv4HourlyUsdMicros: 952,
  });
  expect(usd.paths).toEqual(["/v1/pricing"]);
  expect(asked).toEqual([]);
  expect(
    await readHetznerPrices(hetzner(200, pricing("EUR")).options, "cpx31", "fsn1", usdPer),
  ).toEqual({ serverHourlyUsdMicros: 30_107, primaryIpv4HourlyUsdMicros: 1_048 });
  expect(asked).toEqual(["EUR"]);
  await expect(
    readHetznerPrices(hetzner(200, pricing("EUR")).options, "cpx31", "fsn1", async () => null),
  ).rejects.toMatchObject({
    code: "missing",
    message: "Paws could not convert Hetzner's EUR prices to USD. Try again.",
  });
  await expect(
    readHetznerPrices(hetzner(200, pricing("USD")).options, "cpx31", "ash", usdPer),
  ).rejects.toMatchObject({ code: "missing" });
  await expect(
    readHetznerPrices(hetzner(200, pricing("USD")).options, "cpx99", "fsn1", usdPer),
  ).rejects.toMatchObject({ code: "missing" });
  await expect(
    readHetznerPrices(hetzner(401, { error: {} }).options, "cpx31", "fsn1", usdPer),
  ).rejects.toMatchObject({ code: "unauthorized" });
});

test("the euro rate comes from the European Central Bank's daily reference rates", async () => {
  const urls: string[] = [];
  const ecb =
    (text: string, status = 200) =>
    async (url: string) => {
      urls.push(url);
      return new Response(text, { status });
    };
  const xml = `<Cube time='2026-12-24'><Cube currency='JPY' rate='170.12'/><Cube currency='USD' rate='1.0942'/></Cube>`;
  expect(await ecbUsdPer("EUR", ecb(xml))).toBe(1.0942);
  expect(urls).toEqual([ECB_RATES_URL]);
  expect(await ecbUsdPer("EUR", ecb(xml, 503))).toBeNull();
  expect(await ecbUsdPer("EUR", ecb("<Cube/>"))).toBeNull();
  expect(
    await ecbUsdPer("EUR", async () => {
      throw new Error("offline");
    }),
  ).toBeNull();
  expect(await ecbUsdPer("GBP", ecb(xml))).toBeNull();
  expect(urls).toHaveLength(3);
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
