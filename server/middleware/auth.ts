import type { Request, Response, NextFunction } from 'express';
import { isRecentlyConfirmed, requestSession, type SessionUser } from '../services/sessionService.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

// `code` is what the browser acts on (src/lib/api.ts): sign in again, or type
// the password again.

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const session = requestSession(req, res);
  if (!session) return res.status(401).json({ error: 'Sign in again', code: 'SIGNED_OUT' });
  req.user = session;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin only' });
  }
  next();
}

export function askPasswordAgain(res: Response) {
  return res.status(403).json({ error: 'Type your password again to confirm', code: 'PASSWORD_REQUIRED' });
}

/** For changes that hand out access (agents, API tokens, accounts, two-factor):
 *  a session left open on a desk is not enough. */
export function requireRecentPassword(req: Request, res: Response, next: NextFunction) {
  if (!req.user || !isRecentlyConfirmed(req.user)) return askPasswordAgain(res);
  next();
}
