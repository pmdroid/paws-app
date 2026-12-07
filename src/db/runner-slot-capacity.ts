import { sql, type SQLWrapper } from "drizzle-orm";

export function runnerSlotCapacitySql(
  isolation: SQLWrapper,
  capacity: SQLWrapper,
  desired: SQLWrapper,
  unreported = 1,
) {
  return sql<number>`CASE WHEN ${isolation} = 'issue_vm' THEN 1
    ELSE LEAST(COALESCE(${capacity}, ${unreported}), COALESCE(${desired}, 16)) END`.mapWith(Number);
}
