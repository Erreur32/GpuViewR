import { Router, type Request, type Response, type NextFunction } from 'express';
import {
  authService, canRegister, AccountChangeError, SignInError, REGISTRATION_CLOSED_MESSAGE,
} from '../services/authService.js';
import { LockedError } from '../services/loginGuard.js';
import {
  clearSessionCookie, confirmSession, createSession, deleteSession, isRecentlyConfirmed, requestSession, setSessionCookie,
} from '../services/sessionService.js';
import { UserRepository, type User } from '../database/models/User.js';
import { askPasswordAgain, requireAuth } from '../middleware/auth.js';
import { credentialLimiter } from '../middleware/rateLimit.js';
import { clientIp } from '../utils/clientIp.js';
import { logger } from '../utils/logger.js';
import twoFactorRoutes from './twoFactor.js';

const router = Router();

const publicUser = ({ id, username, role }: Pick<User, 'id' | 'username' | 'role'>) => ({ id, username, role });

/** The named body fields when all are strings, else answers 400. */
function strings<K extends string>(req: Request, res: Response, ...keys: K[]): Record<K, string> | null {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (keys.every((k) => typeof body[k] === 'string')) return body as Record<K, string>;
  res.status(400).json({ error: `${keys.join(' and ')} required` });
  return null;
}

// Says who the cookie belongs to, so the page knows at load (it can't read
// the cookie itself).
router.get('/status', (req, res) => {
  const session = requestSession(req, res);
  res.json({ hasUsers: UserRepository.count() > 0, user: session && publicUser(session) });
});

// Open only for the very first (admin) account, then to a signed-in admin.
// This is the cheap check; the race-safe one is inside authService.register.
router.post('/register', credentialLimiter, async (req, res) => {
  const session = requestSession(req, res);
  const callerIsAdmin = session?.role === 'admin';
  if (!canRegister(UserRepository.count(), callerIsAdmin)) {
    return res.status(403).json({ error: REGISTRATION_CLOSED_MESSAGE });
  }
  if (session && !isRecentlyConfirmed(session)) return askPasswordAgain(res);
  const body = strings(req, res, 'username', 'password');
  if (!body) return;
  try {
    const user = await authService.register(body.username, body.password, { callerIsAdmin });
    logger.info('auth', `Account "${user.username}" (${user.role}) created from ${clientIp(req)}`);
    // An admin adding someone stays signed in as themselves.
    if (!session) setSessionCookie(req, res, createSession(user.id));
    res.json({ user: publicUser(user) });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

router.post('/login', credentialLimiter, async (req, res) => {
  const body = strings(req, res, 'username', 'password');
  if (!body) return;
  const result = await authService.login(body.username, body.password, clientIp(req));
  if ('challenge' in result) return res.json({ challenge: result.challenge });
  setSessionCookie(req, res, result.token);
  res.json({ user: publicUser(result.user) });
});

router.post('/login/code', credentialLimiter, (req, res) => {
  const body = strings(req, res, 'challenge', 'code');
  if (!body) return;
  const { user, token } = authService.loginWithCode(body.challenge, body.code, clientIp(req));
  setSessionCookie(req, res, token);
  res.json({ user: publicUser(user) });
});

// Never 401: signing out with a session that is already over is a success.
router.post('/logout', (req, res) => {
  const session = requestSession(req, res);
  if (session) {
    deleteSession(session);
    logger.info('auth', `"${session.username}" signed out, from ${clientIp(req)}`);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

// The password typed again, before a change that asks for it.
router.post('/confirm', credentialLimiter, requireAuth, async (req, res) => {
  const body = strings(req, res, 'password');
  if (!body) return;
  await authService.checkOwnPassword(req.user!, body.password, clientIp(req));
  confirmSession(req.user!.sessionId);
  res.json({ ok: true });
});

router.post('/password', credentialLimiter, requireAuth, async (req, res) => {
  const body = strings(req, res, 'current_password', 'new_password');
  if (!body) return;
  await authService.changePassword(req.user!, body.current_password, body.new_password, clientIp(req));
  logger.info('auth', `"${req.user!.username}" changed their password, from ${clientIp(req)}`);
  res.json({ ok: true });
});

router.post('/username', credentialLimiter, requireAuth, async (req, res) => {
  const body = strings(req, res, 'current_password', 'new_username');
  if (!body) return;
  const user = await authService.changeUsername(req.user!, body.current_password, body.new_username, clientIp(req));
  logger.info('auth', `"${req.user!.username}" is now "${user.username}"`);
  res.json({ user: publicUser(user) });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user!) });
});

router.use('/totp', twoFactorRoutes);

// Expected refusals, thrown by the services. The rest goes to errorHandler.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
router.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SignInError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof LockedError || err instanceof AccountChangeError) return res.status(err.status).json({ error: err.message });
  next(err);
});

export default router;
