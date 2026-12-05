import type { NextFunction, Request, Response } from 'express';

/**
 * 키마다 1분에 보낼 수 있는 요청 수를 제한한다(메모리 기반, 서버 1대 기준).
 * 키가 새더라도 채널이 도배되지 않게 막는 안전장치다.
 */
export function rateLimit(perMinute: number, now: () => number = Date.now) {
  const windows = new Map<string, { start: number; count: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = String(res.locals.keyIndex ?? req.ip);
    const t = now();
    const w = windows.get(key);
    if (!w || t - w.start >= 60_000) {
      windows.set(key, { start: t, count: 1 });
      next();
      return;
    }
    if (w.count >= perMinute) {
      const retryAfter = Math.ceil((60_000 - (t - w.start)) / 1000);
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ ok: false, error: 'rate_limited', retry_after: retryAfter });
      return;
    }
    w.count += 1;
    next();
  };
}
