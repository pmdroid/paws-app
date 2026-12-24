export interface Clock {
  now(): number;
  mono(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  mono: () => sharedMono(performance.timeOrigin, performance.now()),
};

export function sharedMono(timeOrigin: number, sinceStart: number): number {
  return Math.floor(timeOrigin + sinceStart);
}

export class FakeClock implements Clock {
  private wallMs: number;
  private monoMs: number;

  constructor(start = 0) {
    this.wallMs = start;
    this.monoMs = start;
  }

  now(): number {
    return this.wallMs;
  }

  mono(): number {
    return this.monoMs;
  }

  advance(ms: number): void {
    if (ms < 0) throw new Error("FakeClock cannot move backwards");
    this.wallMs += ms;
    this.monoMs += ms;
  }

  sleep(ms: number): void {
    if (ms < 0) throw new Error("FakeClock cannot move backwards");
    this.wallMs += ms;
  }
}
