import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * Authorization: Bearer <키> 를 검사한다.
 * 길이 차이로 정보가 새지 않도록 해시끼리 고정 시간 비교를 한다.
 */
export function bearerAuth(apiKeys: string[]) {
  const hashes = apiKeys.map(sha256);
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      res.status(401).json({ ok: false, error: 'unauthorized' });
      return;
    }
    const given = sha256(match[1].trim());
    const index = hashes.findIndex((h) => timingSafeEqual(h, given));
    if (index === -1) {
      res.status(401).json({ ok: false, error: 'unauthorized' });
      return;
    }
    // 로그에는 키 값이 아니라 몇 번째 키인지만 남긴다.
    res.locals.keyIndex = index;
    next();
  };
}
