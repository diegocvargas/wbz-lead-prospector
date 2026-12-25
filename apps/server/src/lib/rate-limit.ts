/** Token bucket per isolate/process, to stay under a provider's rate limit. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private readonly ratePerSecond: number,
    private readonly burst = Math.max(1, Math.ceil(ratePerSecond)),
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst;
    this.last = now();
  }

  async take(): Promise<void> {
    for (;;) {
      const t = this.now();
      this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.ratePerSecond);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000)));
    }
  }
}

/** At most `max` hits per key in each window. In memory, so per process or isolate. */
export function windowLimiter(max: number, windowMs: number): (key: string, now?: number) => boolean {
  let start = 0;
  const hits = new Map<string, number>();
  return (key, now = Date.now()) => {
    // One shared window for every key, which also keeps the map from growing for ever.
    if (now - start >= windowMs) {
      start = now;
      hits.clear();
    }
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return n <= max;
  };
}
