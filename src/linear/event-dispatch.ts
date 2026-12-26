export function isPawsStop(body: string | null): boolean {
  return body !== null && /^\/paws\s+stop\b/i.test(body.trim());
}
