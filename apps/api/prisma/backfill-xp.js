// Gives XP for work that was already approved/closed before the Arena existed, so the leaderboard starts full.
// Idempotent (same dedupe keys as the live hooks). Silent: no popups, no notifications.
//   npm run backfill:xp            # do it
//   npm run backfill:xp -- --dry   # only print what would be created
import { PrismaClient } from '@prisma/client';
import { eventsFromTask, eventsFromTicket, streaksFromDays } from '../src/services/gamificationBackfill.js';
import { levelFromXp, newlyEarned } from '../src/services/gamificationRules.js';

const prisma = new PrismaClient();
const dry = process.argv.includes('--dry');
const staff = new Set((await prisma.membership.findMany({ where: { isActive: true, organization: { type: 'INTERNAL' } }, select: { userId: true } })).map((m) => m.userId));

const tasks = await prisma.task.findMany({ where: { status: 'DONE', autoCreated: false, completedAt: { not: null } }, select: { id: true, title: true, priority: true, dueDate: true, completedAt: true, parentId: true, autoCreated: true, assigneeId: true, assignees: { select: { userId: true } } } });
const tickets = await prisma.ticket.findMany({ where: { status: 'CLOSED', closedAt: { not: null } }, select: { id: true, key: true, priority: true, dueDate: true, closedAt: true, assigneeId: true, collaborators: { select: { userId: true } } } });
const events = [...tasks.flatMap((t) => eventsFromTask(t, staff)), ...tickets.flatMap((t) => eventsFromTicket(t, staff))];
console.log(`${tasks.length} approved tasks + ${tickets.length} closed tickets -> ${events.length} XP events for ${new Set(events.map((e) => e.userId)).size} people.`);
if (dry) { await prisma.$disconnect(); process.exit(0); }

let created = 0;
for (let i = 0; i < events.length; i += 1000) created += (await prisma.xpEvent.createMany({ data: events.slice(i, i + 1000), skipDuplicates: true })).count;
console.log(`Created ${created} new event(s) (${events.length - created} already existed).`);

for (const userId of staff) { // recompute totals, streaks and badges from the event log
  const rows = await prisma.xpEvent.findMany({ where: { userId }, select: { action: true, points: true, createdAt: true } });
  if (!rows.length) continue;
  const total = rows.reduce((a, r) => a + r.points, 0), s = streaksFromDays(rows.map((r) => r.createdAt));
  const counts = {};
  rows.forEach((r) => { counts[r.action] = (counts[r.action] || 0) + 1; });
  const existing = await prisma.userGame.findUnique({ where: { userId } });
  const data = { totalXp: total, currentStreak: Math.max(s.current, existing?.currentStreak || 0), longestStreak: Math.max(s.longest, existing?.longestStreak || 0), lastActiveDay: [s.last, existing?.lastActiveDay].filter(Boolean).sort().pop() };
  await prisma.userGame.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  const owned = (await prisma.userBadge.findMany({ where: { userId }, select: { badgeKey: true } })).map((b) => b.badgeKey);
  const fresh = newlyEarned({ ...counts, events: rows.length, streak: data.longestStreak, level: levelFromXp(total) }, owned);
  if (fresh.length) await prisma.userBadge.createMany({ data: fresh.map((b) => ({ userId, badgeKey: b.key })), skipDuplicates: true });
  console.log(`  ${userId}: ${total} XP, level ${levelFromXp(total)}, ${fresh.length} badge(s)`);
}
await prisma.$disconnect();
