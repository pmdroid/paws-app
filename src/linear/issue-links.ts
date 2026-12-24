import { PAWS_KEY_MAX, WORK_KEY_FORMAT } from "../core";

/** Hoot expects Linear issue identifiers in the same format as native Paws keys. */
export function isHootIssueIdentifier(value: string) {
  const match = WORK_KEY_FORMAT.exec(value);
  return match !== null && Number(match[1]) <= PAWS_KEY_MAX;
}

export function isLinearTestIdentifier(id: string) {
  return /^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,8}$/.test(id);
}

export function linearIssueLink(raw: string | null, id: string) {
  const match = raw?.match(
    /^https:\/\/linear\.app\/([a-zA-Z0-9_-]+)\/issue\/([A-Z0-9_-]+)(?:[/?#]|$)/,
  );
  return match?.[2] === id ? `https://linear.app/${match[1]}/issue/${id}` : null;
}

/** Legacy Linear sessions can lack the webhook's team name. */
export function linearTeamKey(identifier: string | null) {
  return identifier ? /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(identifier)?.[1] : undefined;
}
