import { expect, test } from "bun:test";
import { openPostgres } from "./postgres";

test.each([
  ["default", "", 10, 1800],
  ["override", "?maxLifetime=600", 10, 600],
  ["disabled", "?maxLifetime=0", 10, 0],
  ["both pool settings", "?max=4&maxLifetime=600", 4, 600],
] as const)("configures Postgres pool recycling with %s", async (_, suffix, max, maxLifetime) => {
  const url = new URL(`postgres://paws@db.invalid/paws${suffix}`);
  url.searchParams.set("application_name", "paws");
  const { $client } = openPostgres(url.href);
  try {
    expect($client.options).toMatchObject({
      max,
      maxLifetime: maxLifetime * 1000,
      prepare: true,
      query: "application_name\0paws\0jit\0off\0",
    });
  } finally {
    await $client.close();
  }
});
