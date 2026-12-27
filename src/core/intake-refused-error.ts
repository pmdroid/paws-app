export class LinearIntakeRefusedError extends Error {
  /* Invariant: True when intake should stop without posting another activity. */
  readonly quiet: boolean;
  readonly response: boolean;
  readonly journaled: boolean;
  constructor(
    message: string,
    options: { quiet?: boolean; response?: boolean; journaled?: boolean } = {},
  ) {
    super(message);
    this.quiet = options.quiet === true;
    this.response = options.response === true;
    this.journaled = options.journaled === true;
  }
}
