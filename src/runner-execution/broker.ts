export interface RunnerBrokerClient {
  start(executionId: string): Promise<{ alreadyAdmitted: boolean }>;
  /* Invariant: Resolves only after the worker and its owned processes have terminated. Rejection
   * is unconfirmed cleanup.
   */
  stop(executionId: string): Promise<void>;
  alive?(executionId: string): boolean;
  log?(executionId: string): string;
  resetUnit?(executionId: string): Promise<void>;
  discard?(executionId: string): void;
  exitStatus?(executionId: string): Promise<string | undefined>;
  unitResult?(executionId: string): Promise<string | undefined>;
  resume?(executionId: string): Promise<void>;
  sweep?(): Promise<number>;
}
