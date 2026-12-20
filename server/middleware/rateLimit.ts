import { rateLimit } from 'express-rate-limit';

/** Per address (req.ip, see utils/clientIp.ts) and minute. */
const perMinute = (limit: number, skipSuccessfulRequests = false) =>
  rateLimit({ windowMs: 60_000, limit, standardHeaders: 'draft-7', legacyHeaders: false, skipSuccessfulRequests });

// Every API route: accidental floods and scraping.
export const apiLimiter = perMinute(600);

// All of /api/auth, failures only. The lockout itself is services/loginGuard.ts.
export const authLimiter = perMinute(10, true);

// Routes that hash a password or check a code, successes included: hashing
// costs CPU. Room for a full two-factor setup with a few typos.
export const credentialLimiter = perMinute(20);

// Prometheus scrapes on a regular interval: a healthy scraper never trips it.
export const metricsLimiter = perMinute(120);

// Public install endpoints (/install.sh, /agent.mjs), hit a few times per
// host during enrollment.
export const installLimiter = perMinute(30);
