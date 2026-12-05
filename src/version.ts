import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 배포 스크립트가 릴리스 폴더에 남긴 REVISION(커밋 SHA)을 읽는다.
 * 로컬 개발처럼 파일이 없으면 undefined.
 */
export function readRevision(dir: string = process.cwd()): string | undefined {
  try {
    const v = readFileSync(path.join(dir, 'REVISION'), 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}
