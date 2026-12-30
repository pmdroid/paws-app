export function runnerGrantToken(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  return authorization && /^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)
    ? authorization.slice(7)
    : null;
}
