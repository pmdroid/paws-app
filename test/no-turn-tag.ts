import { afterAll, beforeAll } from "bun:test";
import { EXECUTION_TAG_ENV } from "../src/process";

/* Why: A check that Paws runs carries its turn's tag, and an execution folder refuses the tag of
 * another turn. Only the tests that open such folders drop it, so Paws still finds what others leave. */
export function withoutTurnTag(): void {
  const tag = process.env[EXECUTION_TAG_ENV];
  beforeAll(() => {
    delete process.env[EXECUTION_TAG_ENV];
  });
  afterAll(() => {
    if (tag !== undefined) process.env[EXECUTION_TAG_ENV] = tag;
  });
}
