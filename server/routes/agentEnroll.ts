// POST /api/agent-enroll: public, called by the installers. The one-time
// code in the Authorization header is the authentication; the answer is the
// agent's token as plain text, so a shell script needs no JSON parser.

import { Router, type Request, type Response } from 'express';
import { installLimiter } from '../middleware/rateLimit.js';
import { redeemCode } from '../services/enrollment.js';
import { logger } from '../utils/logger.js';

const router = Router();

router.post('/', installLimiter, (req, res, next) => {
  handleRedeem(req, res).catch(next);
});

async function handleRedeem(req: Request, res: Response): Promise<void> {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? await redeemCode(header.slice('Bearer '.length).trim()) : null;
  res.set('Cache-Control', 'no-store').type('text/plain');
  if (!token) {
    logger.warn('agent', `Enrollment code refused (from ${req.ip})`);
    res.status(401).send('Unknown, expired or already used enrollment code\n');
    return;
  }
  res.send(token);
}

export default router;
