export type WorkCommand = {
  type: "stop" | "cancel";
  itemId: string;
  /* Invariant: `dashboard` for Paws itself, else the name of the issue source the command came from. */
  source: string;
  requestedAt: number;
};

export type CommandListener = (command: WorkCommand) => void;

export class CommandBus {
  private readonly listeners = new Set<CommandListener>();

  subscribe(listener: CommandListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(command: WorkCommand): void {
    for (const listener of this.listeners) listener(command);
  }
}

export function parseWorkCommand(payload: unknown): WorkCommand | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (record.type !== "stop" && record.type !== "cancel") return null;
  if (typeof record.source !== "string" || record.source.length === 0) return null;
  if (typeof record.itemId !== "string" || record.itemId.length === 0) return null;
  if (typeof record.requestedAt !== "number" || !Number.isFinite(record.requestedAt)) return null;
  return {
    type: record.type,
    source: record.source,
    itemId: record.itemId,
    requestedAt: record.requestedAt,
  };
}
