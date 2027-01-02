import { expect, test } from "bun:test";
import {
  isTransientDatabaseError,
  isUniqueViolation,
  postgresReason,
  withPostgresReason,
} from "./error-summary";
import { journalCaught } from "./journal";

function failedQuery(cause: object): Error {
  return new Error(
    'Failed query: insert into "runner_command_account" ("command_id") values ($1)\nparams: 01a26762-0c4d',
    { cause },
  );
}

const foreignKey = Object.assign(new Error("insert violates foreign key constraint"), {
  code: "23503",
  constraint: "runner_command_account_account_fk",
  detail: `Key (account_id)=(01M9C) is not present in table "agent_account".${"x".repeat(300)}`,
});

test("the journal line for a failed query names the Postgres code, constraint and detail", () => {
  const lines: string[] = [];
  journalCaught(failedQuery(foreignKey), "test.op", "item", undefined, (line) => lines.push(line));
  expect(lines[0]).toContain("pg=23503 constraint=runner_command_account_account_fk detail=Key");
  expect(lines[0]).not.toContain("x".repeat(201));
});

test("question text keeps the reason and drops the query parameters", () => {
  const text = withPostgresReason(failedQuery(foreignKey));
  expect(text).toStartWith('Failed query: insert into "runner_command_account"');
  expect(text).toContain("pg=23503 constraint=runner_command_account_account_fk");
  expect(text).not.toContain("01a26762");
});

test("deadlocks, serialization failures and lost connections are transient; constraint violations are not", () => {
  for (const code of ["40P01", "40001", "57P01", "57P02", "57P03", "08006"])
    expect(isTransientDatabaseError(failedQuery({ code }))).toBe(true);
  expect(isTransientDatabaseError(failedQuery(foreignKey))).toBe(false);
  expect(
    isTransientDatabaseError(failedQuery({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "40P01" })),
  ).toBe(true);
  for (const code of [
    "ERR_POSTGRES_CONNECTION_REFUSED",
    "ERR_POSTGRES_CONNECTION_CLOSED",
    "ERR_POSTGRES_IDLE_TIMEOUT",
  ])
    expect(isTransientDatabaseError(failedQuery({ code }))).toBe(true);
  expect(isTransientDatabaseError(failedQuery({ code: "ERR_POSTGRES_SERVER_ERROR" }))).toBe(false);
  for (const cause of [{ code: "23505" }, { code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" }])
    expect(isUniqueViolation(failedQuery(cause))).toBe(true);
  expect(isUniqueViolation(failedQuery(foreignKey))).toBe(false);
  expect(isUniqueViolation(new Error("duplicate key value"))).toBe(false);
  expect(postgresReason(Object.assign(new Error("pipe"), { code: "EPIPE" }))).toBeNull();
});
