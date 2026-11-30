import { Router } from 'express';
import { z } from 'zod';
import { requirePermission } from '../middleware/index.js';
import { AppError } from '../errors/AppError.js';
import { parseBody } from '../validators/validate.js';
import * as game from '../services/gamification.service.js';

// GAMIFICATION. Employees only: clients never see XP, levels or leaderboards.
const router = Router();
router.use('/gamification', (req, _res, next) => (req.isInternal ? next() : next(new AppError('Gamification is for team members only.', 403))));
router.use('/gamification', (_req, res, next) => (game.enabled() ? next() : res.json({ enabled: false })));

router.get('/gamification/me', async (req, res) => res.json(await game.getMe(req.currentUser.id)));
router.post('/gamification/checkin', async (req, res) => res.json(await game.checkin(req.currentUser.id)));

router.get('/gamification/leaderboard', async (req, res) => {
  const period = ['week', 'month', 'all'].includes(req.query.period) ? req.query.period : 'week';
  res.json(await game.leaderboard({ period, teamId: req.query.teamId ? String(req.query.teamId) : null, meId: req.currentUser.id }));
});
router.get('/gamification/teams', async (req, res) => {
  const period = ['week', 'month', 'all'].includes(req.query.period) ? req.query.period : 'week';
  res.json(await game.teamLeague({ period, meId: req.currentUser.id }));
});
router.get('/gamification/team-goals', async (req, res) => res.json(await game.teamGoals(req.currentUser.id)));
router.get('/gamification/people', async (req, res) => res.json(await game.colleagues(req.currentUser.id)));
router.get('/gamification/feed', async (_req, res) => res.json(await game.winsFeed()));

router.patch('/gamification/settings', async (req, res) => {
  const { hideFromBoard } = parseBody(z.object({ hideFromBoard: z.boolean() }), req.body);
  await game.setHidden(req.currentUser.id, hideFromBoard);
  res.json({ ok: true, hideFromBoard });
});

router.post('/gamification/kudos', async (req, res) => {
  const { toUserId, message } = parseBody(z.object({ toUserId: z.string().min(1), message: z.string().trim().max(140).optional() }), req.body);
  res.status(201).json(await game.giveKudos(req.currentUser.id, toUserId, message));
});

// Admin: adoption numbers and manual recognition.
router.get('/gamification/admin/adoption', requirePermission('admin.view'), async (_req, res) => res.json(await game.adoption()));
router.post('/gamification/admin/bonus', requirePermission('admin.view'), async (req, res) => {
  const { userId, points, reason } = parseBody(z.object({ userId: z.string().min(1), points: z.number().int().min(1).max(200), reason: z.string().trim().min(3).max(100) }), req.body);
  await game.adminBonus(req.currentUser.id, userId, points, reason);
  res.status(201).json({ ok: true });
});

export default router;
