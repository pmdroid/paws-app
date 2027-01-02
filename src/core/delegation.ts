import { OVER, statesAt } from "./states";

export function delegationHasOpenWork(delegationIdSql: string): string {
  return `EXISTS (SELECT 1 FROM work_item open_delegation WHERE open_delegation.delegation_id = ${delegationIdSql} AND open_delegation.state NOT IN (${OVER.flatMap(
    statesAt,
  )
    .map((state) => `'${state}'`)
    .join(", ")}))`;
}

export function delegationIssueIdSql(item: string): string {
  const briefIssue = `(${item}.brief #>> '{epic,issueId}')`;
  return `CASE WHEN ${briefIssue} IS NOT NULL AND ${briefIssue} <> ${item}.linear_issue_id THEN ${briefIssue} ELSE ${item}.linear_issue_id END`;
}

export function parentTaskKeySql(item: string): string {
  const marker = `':item:' || ${item}.linear_issue_id`;
  const at = `strpos(${item}.task_key, ${marker})`;
  return `CASE WHEN ${item}.task_key IS NOT NULL AND ${at} > 1 THEN substr(${item}.task_key, 1, ${at} - 1) ELSE ${item}.task_key END`;
}
