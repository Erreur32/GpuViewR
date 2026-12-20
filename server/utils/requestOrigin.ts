// The address the browser used, and whether a request comes from our own page.

import type { IncomingMessage } from 'node:http';
import { config } from '../config.js';

const first = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value)?.split(',')[0].trim() ?? '';

/** Read from X-Forwarded-Proto even when the proxy is not declared: a client
 *  forging it only changes its own cookie and its own install script. */
export function isHttps(req: IncomingMessage): boolean {
  return 'encrypted' in req.socket || first(req.headers['x-forwarded-proto']) === 'https';
}

/** `https://host`, as seen by the caller. */
export function requestOrigin(req: IncomingMessage): string {
  return `${isHttps(req) ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`;
}

function hostOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).host : null;
}

/** Browsers attach the session cookie on their own, so what they send must
 *  come from our page. No Origin = not a browser (curl, agents): nothing to
 *  forge there, such a caller has to hold the cookie itself. */
export function isSameOrigin(req: IncomingMessage): boolean {
  if (first(req.headers['sec-fetch-site']) === 'same-origin') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = hostOf(origin);
  if (host === null) return false;
  return [first(req.headers.host), first(req.headers['x-forwarded-host']), hostOf(config.publicUrl)].includes(host);
}
