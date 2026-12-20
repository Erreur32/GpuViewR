// The signed-in user's own two-factor sign-in (Settings > General > Account).
// Mounted under /api/auth/totp, whose error handler answers the refusals.

import { Router, type Request } from 'express';
import { requireAuth, requireRecentPassword } from '../middleware/auth.js';
import { credentialLimiter } from '../middleware/rateLimit.js';
import { UserRepository, type User } from '../database/models/User.js';
import { authService, AccountChangeError } from '../services/authService.js';
import { deleteUserSessions } from '../services/sessionService.js';
import { finishSetup, hasTwoFactor, recoveryCodesLeft, removeTwoFactor, replaceRecoveryCodes, startSetup } from '../services/twoFactor.js';
import { clientIp } from '../utils/clientIp.js';
import { otpauthUri, qrSvg } from '../utils/totp.js';
import { logger } from '../utils/logger.js';

const router = Router();
router.use(requireAuth);

/** The caller's row, with two-factor in the state the route needs. */
function account(req: Request, enabled: boolean): User {
  const user = UserRepository.findById(req.user!.id);
  if (!user) throw new AccountChangeError('Account not found', 404);
  if (hasTwoFactor(user) !== enabled) {
    throw new AccountChangeError(`Two-factor sign-in is already ${enabled ? 'off' : 'on'}`, 409);
  }
  return user;
}

const typedCode = (req: Request): string => (typeof req.body?.code === 'string' ? req.body.code : '');

router.get('/', (req, res) => {
  const user = UserRepository.findById(req.user!.id);
  res.json({ enabled: !!user && hasTwoFactor(user), recovery_codes_left: recoveryCodesLeft(req.user!.id) });
});

// Step 1: a new secret, shown once as a QR code.
router.post('/setup', credentialLimiter, requireRecentPassword, (req, res) => {
  const user = account(req, false);
  const secret = startSetup(user.id);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ secret, qr_svg: qrSvg(otpauthUri(user.username, secret)) });
});

// Step 2: the first code turns it on. Sessions opened with the password alone
// are signed out, except this one.
router.post('/enable', credentialLimiter, requireRecentPassword, (req, res) => {
  const user = account(req, false);
  const codes = finishSetup(user, typedCode(req));
  if (!codes) throw new AccountChangeError('Wrong, expired or already used code. Try the next one.', 400);
  deleteUserSessions(user.id, req.user!.sessionId);
  logger.info('auth', `"${user.username}" turned on two-factor sign-in`);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ recovery_codes: codes });
});

router.post('/disable', credentialLimiter, requireRecentPassword, (req, res) => {
  const user = account(req, true);
  authService.checkOwnCode(user, typedCode(req), clientIp(req));
  removeTwoFactor(user.id);
  logger.warn('auth', `"${user.username}" turned off two-factor sign-in, from ${clientIp(req)}`);
  res.json({ ok: true });
});

router.post('/recovery-codes', credentialLimiter, requireRecentPassword, (req, res) => {
  const user = account(req, true);
  authService.checkOwnCode(user, typedCode(req), clientIp(req));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ recovery_codes: replaceRecoveryCodes(user.id) });
});

export default router;
