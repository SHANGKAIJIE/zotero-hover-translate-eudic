export interface RateLimitWindow {
  windowMs: number;
  max: number;
}

/** 多级滑动窗口限流：各窗口独立过滤，不让短窗口破坏长窗口历史。 */
export function createRateLimiter(
  limits: RateLimitWindow[],
  hooks: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): () => Promise<void> {
  const now = hooks.now ?? (() => Date.now());
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const longestWindow = Math.max(0, ...limits.map((l) => l.windowMs));
  let timestamps: number[] = [];

  return async () => {
    for (;;) {
      const current = now();
      timestamps = timestamps.filter((t) => t > current - longestWindow);
      let waitMs = 0;
      for (const { windowMs, max } of limits) {
        const inWindow = timestamps
          .filter((t) => t > current - windowMs)
          .sort((a, b) => a - b);
        if (inWindow.length >= max) {
          // 需要等到 count-max 个旧请求过期后，当前请求才低于该窗口上限。
          const boundary = inWindow[inWindow.length - max];
          waitMs = Math.max(waitMs, boundary + windowMs - current + 100);
        }
      }
      if (waitMs > 0) {
        if (waitMs >= 300_000) throw new Error("Rate limit exhausted: too many requests");
        await sleep(waitMs);
        continue;
      }
      timestamps.push(now());
      return;
    }
  };
}
