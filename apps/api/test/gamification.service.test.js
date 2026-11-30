import test from 'node:test';
import assert from 'node:assert/strict';

// Tiny in-memory Prisma double covering only what the gamification service touches.
const events = [], games = new Map(), badges = [], notes = [];
let seq = 0;
const match = (e, w = {}) => Object.entries(w).every(([k, v]) => {
  if (k === 'createdAt') return (!v.gte || e.createdAt >= v.gte) && (!v.lt || e.createdAt < v.lt);
  if (k === 'dedupeKey' && v?.in) return v.in.includes(e.dedupeKey);
  return e[k] === v;
});
globalThis.__PRISMA_TEST_DOUBLE__ = {
  membership: {
    findFirst: async () => ({ id: 'm' }),
    findMany: async () => ['u1', 'u2', 'u3', 'u4'].map((id) => ({ userId: id, user: { id, name: `User ${id}`, email: `${id}@x.io`, image: null, game: games.get(id) ? { totalXp: games.get(id).totalXp, currentStreak: games.get(id).currentStreak, hideFromBoard: false } : null }, teamMemberships: id === 'u4' ? [] : [{ teamId: 't1' }] })),
  },
  team: { findMany: async () => [{ id: 't1', name: 'Design' }] },
  user: { findUnique: async ({ where }) => ({ name: `User ${where.id}`, email: `${where.id}@x.io` }) },
  notification: { create: async ({ data }) => { notes.push(data); return data; }, findFirst: async ({ where }) => notes.find((n) => Object.entries(where).every(([k, v]) => n[k] === v)) || null },
  xpEvent: {
    create: async ({ data }) => {
      if (data.dedupeKey && events.some((e) => e.dedupeKey === data.dedupeKey)) throw Object.assign(new Error('dup'), { code: 'P2002' });
      const e = { id: `e${++seq}`, createdAt: new Date(), ...data }; events.push(e); return e;
    },
    count: async ({ where }) => events.filter((e) => match(e, where)).length,
    findMany: async ({ where }) => events.filter((e) => match(e, where)),
    groupBy: async ({ by, where }) => {
      const m = {};
      events.filter((e) => match(e, where)).forEach((e) => { const k = e[by[0]]; (m[k] ||= { n: 0, pts: 0, last: null }); m[k].n++; m[k].pts += e.points; m[k].last = e.createdAt; });
      return Object.entries(m).map(([k, v]) => ({ [by[0]]: k, _count: { _all: v.n }, _sum: { points: v.pts }, _max: { createdAt: v.last } }));
    },
  },
  userGame: {
    findMany: async ({ where }) => [...games.entries()].filter(([, v]) => v.currentStreak >= where.currentStreak.gte && v.lastActiveDay === where.lastActiveDay).map(([userId, v]) => ({ userId, ...v })),
    findUnique: async ({ where }) => games.get(where.userId) || null,
    upsert: async ({ where, create, update }) => {
      const cur = games.get(where.userId);
      const row = cur ? { ...cur, ...Object.fromEntries(Object.entries(update).map(([k, v]) => [k, v?.increment !== undefined ? cur[k] + v.increment : v])) }
        : { currentStreak: 0, longestStreak: 0, lastActiveDay: null, freezes: 1, hideFromBoard: false, totalXp: 0, ...create };
      games.set(where.userId, row); return row;
    },
  },
  userBadge: {
    findMany: async ({ where }) => badges.filter((b) => b.userId === where.userId),
    create: async ({ data }) => { if (badges.some((b) => b.userId === data.userId && b.badgeKey === data.badgeKey)) throw Object.assign(new Error('dup'), { code: 'P2002' }); badges.push(data); return data; },
  },
};
const g = await import('../src/services/gamification.service.js');

const total = () => games.get('u1').totalXp;

test('approved work pays once: the same task approved twice does not pay twice', async () => {
  const task = { id: 't1', title: 'Fix login', priority: 'HIGH', status: 'DONE', completedAt: new Date(), dueDate: null };
  g.onTaskStatus({ task, oldStatus: 'REVIEW', assigneeIds: ['u1'] });
  await new Promise((r) => setTimeout(r, 200));
  const first = total();
  assert.ok(events.some((e) => e.action === 'TASK_DONE' && e.points === 25));
  g.onTaskStatus({ task, oldStatus: 'REVIEW', assigneeIds: ['u1'] }); // reopened and approved again
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(total(), first);
});

test('first event starts a streak, unlocks First steps and pays a quest', async () => {
  assert.equal(games.get('u1').currentStreak, 1);
  assert.ok(badges.some((b) => b.badgeKey === 'first-steps'));
  assert.ok(notes.some((n) => /Badge unlocked/.test(n.title)));
});

test('check-in is paid once a day but always returns state', async () => {
  const a = await g.checkin('u2');
  const again = await g.checkin('u2');
  assert.equal(events.filter((e) => e.userId === 'u2' && e.action === 'CHECKIN').length, 1);
  assert.equal(a.level, 1);
  assert.equal(again.streak.current, 1);
  assert.ok(again.quests.find((q) => q.id === 'd-checkin').done);
});

test('daily cap stops comment farming', async () => {
  for (let i = 0; i < 15; i++) { g.onComment('u3', 'ticket', 'tk', `c${i}`); await new Promise((r) => setTimeout(r, 60)); }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(events.filter((e) => e.userId === 'u3' && e.action === 'COMMENT').length, 5);
});

test('kudos: not to yourself, once per person per day, both sides earn XP', async () => {
  await assert.rejects(() => g.giveKudos('u1', 'u1', 'hi'), /yourself/);
  await g.giveKudos('u1', 'u4', 'great demo');
  assert.ok(events.some((e) => e.userId === 'u4' && e.action === 'KUDOS_RECEIVED' && e.points === 10));
  assert.ok(events.some((e) => e.userId === 'u1' && e.action === 'KUDOS_GIVEN' && e.points === 2));
  await assert.rejects(() => g.giveKudos('u1', 'u4', 'again'), /already/);
});

test('game can be switched off', async () => {
  process.env.GAMIFICATION_ENABLED = 'false';
  const before = events.length;
  assert.equal(await g.award('u1', 'COMMENT', { points: 1 }), null);
  assert.equal(events.length, before);
  delete process.env.GAMIFICATION_ENABLED;
});

test('getMe returns 182 days of activity with today\'s XP, and the team league ranks by average XP', async () => {
  const me = await g.getMe('u1');
  assert.equal(me.activity.length, 182);
  assert.ok(me.todayXp > 0);
  assert.equal(me.weekXp >= me.todayXp, true);
  const league = await g.teamLeague({ period: 'week', meId: 'u1' });
  assert.equal(league.teams.length, 1);
  assert.equal(league.teams[0].mine, true);
  assert.equal(league.teams[0].members, 3);
  assert.ok(league.teams[0].avg > 0);
});

test('Monday recap names last week\'s top 3 once, streak reminder goes out once in the evening', async () => {
  events.push({ id: 'old1', userId: 'u1', action: 'TASK_DONE', points: 80, label: 'x', createdAt: new Date('2026-11-25T10:00:00Z') }, { id: 'old2', userId: 'u2', action: 'TASK_DONE', points: 30, label: 'x', createdAt: new Date('2026-11-26T10:00:00Z') });
  assert.equal(await g.weeklyRecap(new Date('2026-11-28T10:00:00Z')), 0); // Saturday
  const monday = new Date('2026-11-30T05:00:00Z'); // Monday 10:30 IST
  const sent = await g.weeklyRecap(monday);
  assert.equal(sent, 4);
  const recap = notes.find((n) => /Arena recap/.test(n.title) && n.userId === 'u1');
  assert.match(recap.body, /🥇 User u1 \(80 XP\)/);
  assert.match(recap.body, /finished #1 of 2/);
  assert.equal(await g.weeklyRecap(monday), 0); // already sent this week

  games.set('u2', { ...games.get('u2'), currentStreak: 4, lastActiveDay: '2026-11-29', freezes: 1 });
  const evening = new Date('2026-11-30T13:00:00Z'); // 18:30 IST
  assert.equal(await g.streakReminders(new Date('2026-11-30T05:00:00Z')), 0); // too early
  assert.equal(await g.streakReminders(evening), 1);
  assert.equal(await g.streakReminders(evening), 0);
  assert.ok(notes.some((n) => n.userId === 'u2' && /4-day streak ends tonight/.test(n.title)));
});
