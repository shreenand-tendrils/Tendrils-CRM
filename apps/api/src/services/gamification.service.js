// Gamification engine: awards XP for real, reviewed work and healthy habits, tracks streaks, badges and quests.
// Every hook is fire-and-forget and swallows its own errors: gamification can never break a ticket, task or comment.
import { prisma } from '../db.js';
import { hub } from '../realtime/hub.js';
import { notifyUser } from './activity.js';
import { AppError } from '../errors/AppError.js';
import {
  POINTS, DAILY_CAPS, STREAK_BONUS, QUESTS, BADGES, ACTION_LABELS, priorityPoints, timelinessBonus,
  levelFromXp, levelInfo, dayKey, startOfDay, startOfWeek, startOfMonth, nextStreak, newlyEarned, localParts,
} from './gamificationRules.js';

export const enabled = () => process.env.GAMIFICATION_ENABLED !== 'false';
const ready = () => enabled() && !!prisma.xpEvent && !!prisma.userGame;
const nameOf = (u) => u?.name || u?.email || 'A teammate';
const clip = (s, n = 80) => (String(s || '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ''));

// ---- who plays: active employees only (clients never see or earn anything) ----
const staffCache = new Map();
export async function isStaff(userId) {
  const hit = staffCache.get(userId);
  if (hit && hit.t > Date.now()) return hit.v;
  const m = await prisma.membership.findFirst({ where: { userId, isActive: true, organization: { type: 'INTERNAL' } }, select: { id: true } });
  staffCache.set(userId, { v: !!m, t: Date.now() + 60000 });
  return !!m;
}

const gameRow = async (userId) => (await prisma.userGame.findUnique({ where: { userId } })) || { userId, totalXp: 0, currentStreak: 0, longestStreak: 0, lastActiveDay: null, freezes: 1, hideFromBoard: false };

async function countsSince(userId, since) {
  const rows = await prisma.xpEvent.groupBy({ by: ['action'], where: { userId, ...(since ? { createdAt: { gte: since } } : {}) }, _count: { _all: true } });
  return Object.fromEntries(rows.map((r) => [r.action, r._count._all]));
}

/** Core: write one XP event (idempotent via dedupeKey), update totals + streak, tell the person live. */
export async function award(userId, action, o = {}) {
  if (!ready() || !userId || !(await isStaff(userId))) return null;
  const points = o.points ?? 0;
  if (!points) return null;
  const cap = DAILY_CAPS[action];
  if (cap && (await prisma.xpEvent.count({ where: { userId, action, createdAt: { gte: startOfDay() } } })) >= cap) return null;
  let ev;
  try {
    ev = await prisma.xpEvent.create({ data: { userId, action, points, label: clip(o.label || ACTION_LABELS[action] || action, 160), refType: o.refType || null, refId: o.refId || null, dedupeKey: o.dedupeKey || null } });
  } catch (e) {
    if (e?.code === 'P2002') return null; // already paid for this exact thing
    throw e;
  }
  const g = await prisma.userGame.upsert({ where: { userId }, create: { userId, totalXp: Math.max(0, points) }, update: { totalXp: { increment: points } } });
  const before = levelFromXp(g.totalXp - points), after = levelFromXp(g.totalXp);
  const info = levelInfo(g.totalXp);
  hub.sendToUser(userId, { type: 'xp', points, label: ev.label, action, totalXp: g.totalXp, level: after, levelTitle: info.title, levelUp: after > before, badge: o.badge || null });
  if (after > before) {
    notifyUser({ userId, type: 'SYSTEM', title: `Level up! You are now level ${after} · ${info.title}`, body: `You reached ${g.totalXp} XP. Keep it going!`, href: '/arena' }).catch(() => {});
  }
  if (!o.noStreak) await touchStreak(userId);
  if (!o.noBadges) await checkBadges(userId);
  if (!o.noQuests) await checkQuests(userId);
  return ev;
}

/** Activity on a new day extends the streak; one missed day is forgiven by a freeze. Milestones pay a bonus. */
export async function touchStreak(userId) {
  if (!ready()) return null;
  const today = dayKey(), g = await gameRow(userId), n = nextStreak(g, today);
  if (!n.changed) return g;
  const row = await prisma.userGame.upsert({
    where: { userId },
    create: { userId, currentStreak: n.currentStreak, longestStreak: n.longestStreak, lastActiveDay: n.lastActiveDay, freezes: n.freezes },
    update: { currentStreak: n.currentStreak, longestStreak: n.longestStreak, lastActiveDay: n.lastActiveDay, freezes: n.freezes },
  });
  const bonus = STREAK_BONUS[n.currentStreak];
  if (bonus) await award(userId, 'STREAK', { points: bonus, label: `${n.currentStreak}-day streak bonus`, dedupeKey: `streak:${userId}:${n.currentStreak}:${today}`, noStreak: true, noQuests: true });
  return row;
}

async function loadStats(userId) {
  const [counts, g] = await Promise.all([countsSince(userId, null), gameRow(userId)]);
  const events = Object.values(counts).reduce((a, b) => a + b, 0);
  return { ...counts, events, streak: Math.max(g.currentStreak, g.longestStreak), level: levelFromXp(g.totalXp) };
}

export async function checkBadges(userId) {
  const owned = (await prisma.userBadge.findMany({ where: { userId }, select: { badgeKey: true } })).map((b) => b.badgeKey);
  const fresh = newlyEarned(await loadStats(userId), owned);
  for (const b of fresh) {
    try { await prisma.userBadge.create({ data: { userId, badgeKey: b.key } }); } catch (e) { if (e?.code === 'P2002') continue; throw e; }
    notifyUser({ userId, type: 'SYSTEM', title: `Badge unlocked: ${b.name}`, body: b.desc, href: '/arena' }).catch(() => {});
    await award(userId, 'BADGE', { points: POINTS.BADGE, label: `Badge: ${b.name}`, dedupeKey: `badge:${userId}:${b.key}`, noBadges: true, noQuests: true, noStreak: true, badge: { key: b.key, name: b.name, icon: b.icon } });
  }
  return fresh;
}

// ---- Quests ----
const periodStart = (p) => (p === 'day' ? startOfDay() : startOfWeek());
const periodKey = (p) => dayKey(periodStart(p));
async function questProgress(userId) {
  const [day, week, weekEvents] = await Promise.all([
    countsSince(userId, startOfDay()), countsSince(userId, startOfWeek()),
    prisma.xpEvent.findMany({ where: { userId, createdAt: { gte: startOfWeek() } }, select: { createdAt: true }, take: 2000 }),
  ]);
  const activeDays = new Set(weekEvents.map((e) => dayKey(e.createdAt))).size;
  return QUESTS.map((q) => {
    const src = q.period === 'day' ? day : week;
    const value = q.metric === 'ACTIVE_DAYS' ? activeDays : (src[q.metric] || 0);
    return { ...q, value: Math.min(value, q.goal), done: value >= q.goal };
  });
}
export async function checkQuests(userId) {
  const done = (await questProgress(userId)).filter((x) => x.done).map((q) => ({ q, key: `quest:${q.id}:${periodKey(q.period)}:${userId}` }));
  if (!done.length) return;
  const paid = new Set((await prisma.xpEvent.findMany({ where: { dedupeKey: { in: done.map((d) => d.key) } }, select: { dedupeKey: true } })).map((r) => r.dedupeKey));
  for (const { q, key } of done.filter((d) => !paid.has(d.key))) {
    await award(userId, 'QUEST', { points: q.xp, label: `Quest complete: ${q.title}`, dedupeKey: key, noQuests: true, noStreak: true });
  }
}

// ---- Hooks called from the existing services. Never awaited, never throw. ----
const safe = (fn) => (...a) => { Promise.resolve().then(() => fn(...a)).catch((e) => console.error('[game]', e.message)); };
const uniq = (ids) => [...new Set((ids || []).filter(Boolean))];

export const onTaskStatus = safe(async ({ task, oldStatus, assigneeIds }) => {
  if (!ready() || !task) return;
  const ids = uniq(assigneeIds?.length ? assigneeIds : [task.assigneeId]);
  const title = clip(task.title, 60);
  if (task.status === 'REVIEW' && oldStatus !== 'REVIEW' && oldStatus !== 'DONE' && !task.parentId) {
    for (const u of ids) await award(u, 'TASK_REVIEW', { points: POINTS.TASK_REVIEW, label: `Sent to review: ${title}`, refType: 'task', refId: task.id, dedupeKey: `task-review:${task.id}:${u}` });
  }
  if (task.status === 'DONE' && oldStatus !== 'DONE' && !task.autoCreated) { // a ticket's mirror task is paid through the ticket
    const t = timelinessBonus({ dueDate: task.dueDate, completedAt: task.completedAt || new Date() });
    for (const u of ids) {
      if (task.parentId) { await award(u, 'SUBTASK_DONE', { points: POINTS.SUBTASK_DONE, label: `Subtask done: ${title}`, refType: 'task', refId: task.id, dedupeKey: `task-done:${task.id}:${u}` }); continue; }
      await award(u, 'TASK_DONE', { points: priorityPoints(POINTS.TASK_DONE, task.priority), label: `Task approved: ${title}`, refType: 'task', refId: task.id, dedupeKey: `task-done:${task.id}:${u}` });
      if (t.onTime) await award(u, 'ON_TIME', { points: POINTS.ON_TIME, label: `On time: ${title}`, refType: 'task', refId: task.id, dedupeKey: `task-ontime:${task.id}:${u}` });
      if (t.early) await award(u, 'EARLY', { points: POINTS.EARLY, label: `A day early: ${title}`, refType: 'task', refId: task.id, dedupeKey: `task-early:${task.id}:${u}` });
    }
  }
});

export const onTicketClosed = safe(async (ticketId) => {
  if (!ready()) return;
  const t = await prisma.ticket.findUnique({ where: { id: ticketId }, select: { id: true, key: true, title: true, priority: true, assigneeId: true, dueDate: true, closedAt: true, collaborators: { select: { userId: true } } } });
  if (!t) return;
  const label = `${t.key} closed`;
  const tl = timelinessBonus({ dueDate: t.dueDate, completedAt: t.closedAt || new Date() });
  if (t.assigneeId) {
    await award(t.assigneeId, 'TICKET_CLOSED', { points: priorityPoints(POINTS.TICKET_CLOSED, t.priority), label, refType: 'ticket', refId: t.id, dedupeKey: `ticket-closed:${t.id}:${t.assigneeId}` });
    if (tl.onTime) await award(t.assigneeId, 'ON_TIME', { points: POINTS.ON_TIME, label: `On time: ${t.key}`, refType: 'ticket', refId: t.id, dedupeKey: `ticket-ontime:${t.id}:${t.assigneeId}` });
  }
  for (const u of uniq(t.collaborators.map((c) => c.userId)).filter((id) => id !== t.assigneeId)) {
    await award(u, 'TICKET_COLLAB', { points: POINTS.TICKET_COLLAB, label: `Helped close ${t.key}`, refType: 'ticket', refId: t.id, dedupeKey: `ticket-collab:${t.id}:${u}` });
  }
});

export const onCreated = safe(async (kind, userId, ref) => {
  if (!ready()) return;
  const isTicket = kind === 'ticket';
  await award(userId, isTicket ? 'TICKET_CREATED' : 'TASK_CREATED', { points: isTicket ? POINTS.TICKET_CREATED : POINTS.TASK_CREATED, label: `${isTicket ? 'Raised' : 'Created'}: ${clip(ref.title, 60)}`, refType: kind, refId: ref.id, dedupeKey: `${kind}-created:${ref.id}:${userId}` });
});
export const onComment = safe(async (userId, refType, refId, commentId) => {
  if (!ready()) return;
  await award(userId, 'COMMENT', { points: POINTS.COMMENT, label: `Commented on a ${refType}`, refType, refId, dedupeKey: commentId ? `comment:${commentId}` : null });
});
export const onDailyUpdate = safe(async (userId, day) => {
  if (!ready()) return;
  await award(userId, 'DAILY_UPDATE', { points: POINTS.DAILY_UPDATE, label: 'Posted a daily update', dedupeKey: `update:${userId}:${day}` });
});

/** Called when the app opens: counts as today's activity (streak) and pays the check-in once a day. */
export async function checkin(userId) {
  if (!ready() || !(await isStaff(userId))) return { enabled: false };
  await touchStreak(userId);
  await award(userId, 'CHECKIN', { points: POINTS.CHECKIN, label: 'Daily check-in', dedupeKey: `checkin:${userId}:${dayKey()}` });
  return getMe(userId);
}

export async function giveKudos(fromId, toId, message) {
  if (!ready()) throw new AppError('Recognition is not enabled.', 503);
  if (fromId === toId) throw new AppError('Send kudos to a teammate, not yourself.', 400, 'KUDOS_SELF');
  if (!(await isStaff(toId))) throw new AppError('You can send kudos to employees only.', 400, 'KUDOS_NOT_STAFF');
  const today = dayKey();
  const given = await prisma.xpEvent.count({ where: { userId: fromId, action: 'KUDOS_GIVEN', createdAt: { gte: startOfDay() } } });
  if (given >= DAILY_CAPS.KUDOS_GIVEN) throw new AppError(`You can send ${DAILY_CAPS.KUDOS_GIVEN} kudos a day. Come back tomorrow!`, 429, 'KUDOS_LIMIT');
  const [from, to] = await Promise.all([prisma.user.findUnique({ where: { id: fromId }, select: { name: true, email: true } }), prisma.user.findUnique({ where: { id: toId }, select: { name: true, email: true } })]);
  const mine = await award(fromId, 'KUDOS_GIVEN', { points: POINTS.KUDOS_GIVEN, label: `Kudos to ${nameOf(to)}`, dedupeKey: `kudos:${fromId}:${toId}:${today}`, noQuests: true });
  if (!mine) throw new AppError(`You already sent kudos to ${nameOf(to)} today.`, 409, 'KUDOS_ALREADY');
  const note = message ? `: “${clip(message, 140)}”` : '';
  await award(toId, 'KUDOS_RECEIVED', { points: POINTS.KUDOS_RECEIVED, label: `Kudos from ${nameOf(from)}${note}`, dedupeKey: `kudos-in:${fromId}:${toId}:${today}` });
  notifyUser({ userId: toId, type: 'SYSTEM', title: `${nameOf(from)} sent you kudos 🎉`, body: message ? clip(message, 200) : 'Nice work!', href: '/arena' }).catch(() => {});
  await checkQuests(fromId);
  return { ok: true };
}

export async function adminBonus(adminId, userId, points, reason) {
  if (!(await isStaff(userId))) throw new AppError('Bonus XP can go to employees only.', 400);
  const ev = await award(userId, 'BONUS', { points, label: `Bonus: ${clip(reason, 100)}`, dedupeKey: `bonus:${adminId}:${userId}:${Date.now()}` });
  if (!ev) throw new AppError('Could not grant XP.', 500);
  return ev;
}

// ---- Read models ----
export async function setHidden(userId, hideFromBoard) {
  return prisma.userGame.upsert({ where: { userId }, create: { userId, hideFromBoard }, update: { hideFromBoard } });
}

export async function getMe(userId) {
  const [g, counts, owned, quests, recent] = await Promise.all([
    gameRow(userId), countsSince(userId, null),
    prisma.userBadge.findMany({ where: { userId }, orderBy: { earnedAt: 'desc' } }),
    questProgress(userId),
    prisma.xpEvent.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 12, select: { id: true, action: true, points: true, label: true, createdAt: true } }),
  ]);
  const stats = { ...counts, events: Object.values(counts).reduce((a, b) => a + b, 0), streak: Math.max(g.currentStreak, g.longestStreak), level: levelFromXp(g.totalXp) };
  const when = Object.fromEntries(owned.map((b) => [b.badgeKey, b.earnedAt]));
  const [week, all] = await Promise.all([leaderboard({ period: 'week', meId: userId }), leaderboard({ period: 'all', meId: userId })]);
  const today = dayKey(), yday = dayKey(new Date(Date.now() - 86400000));
  const activity = await activityDays(userId);
  const weekFrom = dayKey(startOfWeek());
  return {
    enabled: true, userId, ...levelInfo(g.totalXp),
    streak: { current: g.lastActiveDay === today || g.lastActiveDay === yday ? g.currentStreak : 0, longest: g.longestStreak, freezes: g.freezes, activeToday: g.lastActiveDay === today },
    hideFromBoard: g.hideFromBoard,
    badges: BADGES.map((b) => ({ key: b.key, name: b.name, desc: b.desc, icon: b.icon, goal: b.goal, value: Math.min(stats[b.stat] || 0, b.goal), earnedAt: when[b.key] || null })),
    quests: quests.map(({ id, period, title, desc, goal, xp, icon, value, done }) => ({ id, period, title, desc, goal, xp, icon, value, done })),
    recent, ranks: { week: week.me?.rank ?? null, all: all.me?.rank ?? null, of: all.totalParticipants },
    activity, todayXp: activity.find((d) => d.day === today)?.xp || 0, weekXp: activity.filter((d) => d.day >= weekFrom).reduce((a, d) => a + d.xp, 0),
  };
}

/** XP per day for the last 26 weeks (feeds the heatmap and the weekly bars). */
async function activityDays(userId, days = 182) {
  const from = startOfDay(new Date(Date.now() - (days - 1) * 86400000));
  const rows = await prisma.xpEvent.findMany({ where: { userId, createdAt: { gte: from } }, select: { createdAt: true, points: true }, take: 20000 });
  const by = new Map();
  for (const r of rows) { const k = dayKey(r.createdAt); by.set(k, (by.get(k) || 0) + r.points); }
  return Array.from({ length: days }, (_, i) => { const day = dayKey(new Date(from.getTime() + i * 86400000 + 43200000)); return { day, xp: by.get(day) || 0 }; });
}

/** Team league: teams ranked by average XP per member, so a small team can beat a big one. */
export async function teamLeague({ period = 'week', meId = null }) {
  const since = period === 'week' ? startOfWeek() : period === 'month' ? startOfMonth() : null;
  const [dir, cur, teams] = await Promise.all([staffDirectory(), sums(since, null), prisma.team.findMany({ where: { isActive: true, organization: { type: 'INTERNAL' } }, select: { id: true, name: true } })]);
  const people = [...dir.values()];
  const rows = teams.map((t) => {
    const m = people.filter((u) => u.teamIds.includes(t.id)), xp = m.reduce((a, u) => a + (cur.get(u.id) || 0), 0);
    return { teamId: t.id, name: t.name, xp, members: m.length, active: m.filter((u) => (cur.get(u.id) || 0) > 0).length, avg: m.length ? Math.round(xp / m.length) : 0, mine: m.some((u) => u.id === meId) };
  }).filter((r) => r.members > 0).sort((a, b) => b.avg - a.avg || b.xp - a.xp);
  rows.forEach((r, i) => { r.rank = i + 1; });
  return { period, teams: rows };
}

async function staffDirectory() {
  const rows = await prisma.membership.findMany({
    where: { isActive: true, organization: { type: 'INTERNAL' } },
    select: { userId: true, user: { select: { id: true, name: true, email: true, image: true, game: { select: { totalXp: true, currentStreak: true, hideFromBoard: true } } } }, teamMemberships: { select: { teamId: true } } },
  });
  const byId = new Map();
  for (const m of rows) { const cur = byId.get(m.userId); if (cur) cur.teamIds.push(...m.teamMemberships.map((t) => t.teamId)); else byId.set(m.userId, { ...m.user, teamIds: m.teamMemberships.map((t) => t.teamId) }); }
  return byId;
}
const sums = async (gte, lt) => new Map((await prisma.xpEvent.groupBy({ by: ['userId'], where: { ...(gte || lt ? { createdAt: { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } } : {}) }, _sum: { points: true } })).map((r) => [r.userId, r._sum.points || 0]));

export async function leaderboard({ period = 'week', teamId = null, meId = null }) {
  const since = period === 'week' ? startOfWeek() : period === 'month' ? startOfMonth() : null;
  const [dir, cur] = await Promise.all([staffDirectory(), sums(since, null)]);
  const rows = [...dir.values()].filter((u) => (!teamId || u.teamIds.includes(teamId)) && (cur.get(u.id) > 0 || u.id === meId) && (!u.game?.hideFromBoard || u.id === meId))
    .map((u) => ({ userId: u.id, name: nameOf(u), image: u.image || null, xp: cur.get(u.id) || 0, level: levelFromXp(u.game?.totalXp || 0), title: levelInfo(u.game?.totalXp || 0).title, streak: u.game?.currentStreak || 0, hidden: !!u.game?.hideFromBoard, isMe: u.id === meId }))
    .sort((a, b) => b.xp - a.xp || a.name.localeCompare(b.name));
  rows.forEach((r, i) => { r.rank = i + 1; });
  let mostImproved = [];
  if (since) { // this period against the one before it: rewards effort, not just seniority
    const span = Date.now() - since.getTime(), prev = await sums(new Date(since.getTime() - span), since);
    mostImproved = rows.map((r) => ({ userId: r.userId, name: r.name, image: r.image, delta: r.xp - (prev.get(r.userId) || 0), xp: r.xp })).filter((r) => r.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 3);
  }
  const me = rows.find((r) => r.isMe);
  return { period, entries: rows.slice(0, 50), me: me ? { rank: me.rank, xp: me.xp } : null, mostImproved, totalParticipants: rows.length };
}

export async function teamGoals(userId) {
  const mems = await prisma.membership.findMany({ where: { userId, isActive: true, organization: { type: 'INTERNAL' } }, select: { teamMemberships: { select: { team: { select: { id: true, name: true, isActive: true, _count: { select: { members: true } } } } } } } });
  const teams = [...new Map(mems.flatMap((m) => m.teamMemberships.map((t) => t.team)).filter((t) => t.isActive).map((t) => [t.id, t])).values()];
  const weekStart = startOfWeek();
  return Promise.all(teams.map(async (t) => {
    const [tasks, tickets] = await Promise.all([
      prisma.task.count({ where: { teamId: t.id, status: 'DONE', autoCreated: false, completedAt: { gte: weekStart } } }),
      prisma.ticket.count({ where: { teamId: t.id, status: 'CLOSED', closedAt: { gte: weekStart } } }),
    ]);
    const goal = Math.max(5, t._count.members * 3), done = tasks + tickets;
    return { teamId: t.id, name: t.name, members: t._count.members, tasks, tickets, done, goal, pct: Math.min(100, Math.round((done / goal) * 100)) };
  }));
}

export async function winsFeed(limit = 25) {
  const rows = await prisma.xpEvent.findMany({ where: { action: { in: ['TASK_DONE', 'TICKET_CLOSED', 'BADGE', 'STREAK', 'KUDOS_RECEIVED'] } }, orderBy: { createdAt: 'desc' }, take: limit * 2, include: { user: { select: { id: true, name: true, email: true, image: true, game: { select: { hideFromBoard: true } } } } } });
  return rows.filter((r) => !r.user.game?.hideFromBoard).slice(0, limit).map((r) => ({ id: r.id, action: r.action, label: r.label, points: r.points, createdAt: r.createdAt, user: { id: r.user.id, name: nameOf(r.user), image: r.user.image || null } }));
}

/** Admin view: is the team actually using the system? */
export async function adoption() {
  const [dir, w, m, events] = await Promise.all([staffDirectory(), sums(new Date(Date.now() - 7 * 86400000)), sums(new Date(Date.now() - 30 * 86400000)), prisma.xpEvent.groupBy({ by: ['action'], where: { createdAt: { gte: new Date(Date.now() - 7 * 86400000) } }, _count: { _all: true }, _sum: { points: true } })]);
  const lastSeen = new Map((await prisma.xpEvent.groupBy({ by: ['userId'], _max: { createdAt: true } })).map((r) => [r.userId, r._max.createdAt]));
  const people = [...dir.values()].map((u) => ({ userId: u.id, name: nameOf(u), level: levelFromXp(u.game?.totalXp || 0), totalXp: u.game?.totalXp || 0, streak: u.game?.currentStreak || 0, xp7: w.get(u.id) || 0, xp30: m.get(u.id) || 0, lastActive: lastSeen.get(u.id) || null })).sort((a, b) => b.xp7 - a.xp7);
  return { staff: people.length, active7: people.filter((p) => p.xp7 > 0).length, active30: people.filter((p) => p.xp30 > 0).length, xp7: people.reduce((a, p) => a + p.xp7, 0), byAction: events.map((e) => ({ action: e.action, label: ACTION_LABELS[e.action] || e.action, count: e._count._all, xp: e._sum.points || 0 })).sort((a, b) => b.count - a.count), people };
}

/** Teammates a person can send kudos to. */
export async function colleagues(meId) {
  return [...(await staffDirectory()).values()].filter((u) => u.id !== meId).map((u) => ({ id: u.id, name: nameOf(u) })).sort((a, b) => a.name.localeCompare(b.name));
}

// ---- Scheduled nudges (called by services/scheduler.js; both are safe to call often) ----
/** Monday morning: tell everyone who topped last week and how they did. Sent once per week. */
export async function weeklyRecap(now = new Date()) {
  if (!ready()) return 0;
  const { weekday, hour } = localParts(now);
  if (weekday !== 'Mon' || hour < 9) return 0;
  const thisWeek = startOfWeek(now), href = `/arena?week=${dayKey(thisWeek)}`;
  if (await prisma.notification.findFirst({ where: { href }, select: { id: true } })) return 0;
  const last = new Date(thisWeek.getTime() - 7 * 86400000);
  const [dir, xp] = await Promise.all([staffDirectory(), sums(last, thisWeek)]);
  const ranked = [...dir.values()].filter((u) => xp.get(u.id) > 0).sort((a, b) => xp.get(b.id) - xp.get(a.id));
  if (!ranked.length) return 0;
  const top = ranked.filter((u) => !u.game?.hideFromBoard).slice(0, 3).map((u, i) => `${['🥇', '🥈', '🥉'][i]} ${nameOf(u)} (${xp.get(u.id)} XP)`).join('  ');
  let sent = 0;
  for (const u of dir.values()) {
    const mine = xp.get(u.id) || 0, rank = ranked.findIndex((r) => r.id === u.id) + 1;
    await notifyUser({ userId: u.id, type: 'SYSTEM', title: 'Arena recap: last week’s top 3', href, body: `${top}\n${mine ? `You earned ${mine} XP and finished #${rank} of ${ranked.length}.` : 'You did not earn XP last week. A new week is a fresh start!'}` });
    sent += 1;
  }
  return sent;
}

/** Evening nudge for people whose streak (3+ days) will break tonight. At most one per person per day. */
export async function streakReminders(now = new Date()) {
  if (!ready() || localParts(now).hour < 18) return 0;
  const today = dayKey(now), yday = dayKey(new Date(now.getTime() - 86400000));
  const rows = await prisma.userGame.findMany({ where: { currentStreak: { gte: 3 }, lastActiveDay: yday }, select: { userId: true, currentStreak: true, freezes: true } });
  let sent = 0;
  for (const r of rows) {
    if (!(await isStaff(r.userId))) continue;
    const href = `/arena?streak=${today}`;
    if (await prisma.notification.findFirst({ where: { userId: r.userId, href }, select: { id: true } })) continue;
    await notifyUser({ userId: r.userId, type: 'SYSTEM', title: `Your ${r.currentStreak}-day streak ends tonight`, href, body: r.freezes > 0 ? 'Open Tendrils to keep it going. (You also have a streak freeze as a safety net.)' : 'Open Tendrils and finish one thing to keep it alive.' });
    sent += 1;
  }
  return sent;
}
