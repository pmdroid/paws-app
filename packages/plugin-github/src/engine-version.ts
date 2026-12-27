/* Invariant: Raise this whenever a function of the engine takes or returns something else, or something it shares with Paws changes its shape. A Paws that expects another number leaves the package off, so one made for another Paws can't break a merge. */
export const GITHUB_ENGINE_VERSION = 1;
