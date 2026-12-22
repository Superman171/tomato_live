import { createHmac, timingSafeEqual } from 'node:crypto';
import { unauthorized } from '../../lib/errors.js';

export const TOLERANCE_SECONDS = 300;

const hmac = (secret: string, timestamp: string, raw: Buffer) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest();

export function sign(secret: string, raw: Buffer | string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${hmac(secret, String(timestamp), Buffer.from(raw)).toString('hex')}`;
}

/** Throws 401 unless the header is a fresh, genuine signature of exactly these bytes. */
export function verify(secret: string, raw: Buffer, header: string | undefined, now = Date.now()): void {
  const parts = (header ?? '').split(',').map((p) => p.trim().split('='));
  const timestamp = parts.find(([k]) => k === 't')?.[1] ?? '';
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
  if (!/^\d{1,12}$/.test(timestamp) || signatures.length === 0) {
    throw unauthorized('X-Signature is missing or malformed', 'INVALID_SIGNATURE');
  }
  const expected = hmac(secret, timestamp, raw);
  const genuine = signatures.some((s) => /^[0-9a-f]{64}$/i.test(s) && timingSafeEqual(Buffer.from(s, 'hex'), expected));
  if (!genuine) throw unauthorized('X-Signature does not match the body', 'INVALID_SIGNATURE');
  if (Math.abs(now / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) {
    throw unauthorized('X-Signature timestamp is outside the 5 minute window', 'STALE_SIGNATURE');
  }
}
