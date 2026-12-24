import { MCP_TOKEN_LOOKUP_LIMIT } from "../db";
import { pawsTokensIn } from "./tokens";

type FakeConnection = {
  tokens: Set<string>;
  expiresAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
};

export type FakeTokenScanCall = { now: number; lookedUp: number; revoked: string[] };

export class FakeMcpTokenScanner {
  readonly calls: FakeTokenScanCall[] = [];
  private readonly connections = new Map<string, FakeConnection>();

  seed(input: { id: string; tokens: readonly string[]; expiresAt: number }): void {
    this.connections.set(input.id, {
      tokens: new Set(input.tokens),
      expiresAt: input.expiresAt,
      revokedAt: null,
      revokedReason: null,
    });
  }

  revokedReason(id: string): string | null {
    return this.connections.get(id)?.revokedReason ?? null;
  }

  tokenWorks(token: string, now: number): boolean {
    for (const connection of this.connections.values())
      if (connection.tokens.has(token))
        return connection.revokedAt === null && connection.expiresAt > now;
    return false;
  }

  async revokeTokensInText(text: string, now: number): Promise<boolean> {
    const tokens = pawsTokensIn(text);
    const lookedUp = tokens.slice(0, MCP_TOKEN_LOOKUP_LIMIT);
    const revoked: string[] = [];
    for (const [id, connection] of this.connections) {
      if (connection.revokedAt !== null || connection.expiresAt <= now) continue;
      if (!lookedUp.some((token) => connection.tokens.has(token))) continue;
      connection.revokedAt = now;
      connection.revokedReason = "token_exposed";
      revoked.push(id);
    }
    this.calls.push({ now, lookedUp: lookedUp.length, revoked });
    return tokens.length > 0;
  }
}
