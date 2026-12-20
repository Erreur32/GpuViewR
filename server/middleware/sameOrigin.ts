import type { Request, Response, NextFunction } from 'express';
import { isSameOrigin } from '../utils/requestOrigin.js';
import { logger } from '../utils/logger.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** CSRF guard, on top of the SameSite=Strict cookie. */
export function requireSameOrigin(req: Request, res: Response, next: NextFunction) {
  if (SAFE_METHODS.has(req.method) || isSameOrigin(req)) return next();
  logger.warn('http', `Cross-origin ${req.method} refused from ${req.ip}. Behind a reverse proxy, set PUBLIC_URL`);
  res.status(403).json({ error: 'Cross-origin request refused. Behind a reverse proxy, set PUBLIC_URL to the address you open.' });
}
