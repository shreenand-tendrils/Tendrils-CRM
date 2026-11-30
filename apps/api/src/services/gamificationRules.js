// Pure gamification rules: points, levels, badges, quests, day math. No database here, so it is unit-tested.

export const TZ = process.env.GAMIFICATION_TZ || 'Asia/Kolkata';

export const POINTS = {
  TASK_DONE: { LOW: 10, MEDIUM: 15, HIGH: 25, URGENT: 35 }, // approved work, by priority
  SUBTASK_DONE: 3,
  TASK_REVIEW: 3,        // submitted to review (nudges people to hand work in)
  ON_TIME: 10,           // approved on or before the due date
  EARLY: 5,              // ...and at least a day early
  TICKET_CLOSED: { LOW: 15, MEDIUM: 25, HIGH: 40, URGENT: 55 },
  TICKET_COLLAB: 10,     // collaborators on a closed ticket
  TICKET_CREATED: 3, TASK_CREATED: 2, COMMENT: 1, DAILY_UPDATE: 10, CHECKIN: 2,
  KUDOS_RECEIVED: 10, KUDOS_GIVEN: 2, BADGE: 20,
};
export const DAILY_CAPS = { TICKET_CREATED: 5, TASK_CREATED: 5, COMMENT: 5, KUDOS_GIVEN: 3 }; // events per day, stops spam-farming

export const priorityPoints = (table, priority) => (typeof table === 'number' ? table : table[priority] ?? table.MEDIUM);

/** Extra points for finishing on time. Returns { onTime, early, bonus }. */
export function timelinessBonus({ dueDate, completedAt }) {
  if (!dueDate || !completedAt) return { onTime: false, early: false, bonus: 0 };
  const due = new Date(dueDate).getTime(), done = new Date(completedAt).getTime();
  const endOfDue = due + (new Date(dueDate).getUTCHours() === 0 && new Date(dueDate).getUTCMinutes() === 0 ? 86400000 : 0); // a date-only due date lasts the whole day
  if (done > endOfDue) return { onTime: false, early: false, bonus: 0 };
  const early = due - done >= 86400000;
  return { onTime: true, early, bonus: POINTS.ON_TIME + (early ? POINTS.EARLY : 0) };
}

// ---- Levels: level n starts at 60·(n−1)² + 190·(n−1) XP -> L2 250, L3 620, L4 1110, L5 1720, L8 4270, L10 6570, L12 9350, L18 20570.
// Roughly: L2 in a week of steady work, L5 in ~2 months, L10 in about a year. ----
export const levelStart = (n) => 60 * (n - 1) ** 2 + 190 * (n - 1);
export const levelFromXp = (xp) => Math.max(1, Math.floor((-190 + Math.sqrt(36100 + 240 * Math.max(0, xp))) / 120) + 1);
export function levelInfo(xp) {
  const level = levelFromXp(xp), from = levelStart(level), to = levelStart(level + 1);
  return { level, title: levelTitle(level), xp, into: xp - from, span: to - from, next: to, pct: Math.min(100, Math.round(((xp - from) / (to - from)) * 100)) };
}
const TITLES = [[1, 'Rookie'], [3, 'Contributor'], [5, 'Pro'], [8, 'Expert'], [12, 'Master'], [18, 'Legend']];
export const levelTitle = (level) => [...TITLES].reverse().find(([from]) => level >= from)[1];

// ---- Days (all "today / this week" logic runs in one timezone so a night owl's streak is not cut at UTC midnight) ----
export function dayKey(date = new Date(), tz = TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
const tzOffsetMs = (tz, d) => new Date(d.toLocaleString('en-US', { timeZone: tz })).getTime() - new Date(d.toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
export function startOfDay(date = new Date(), tz = TZ) {
  const off = tzOffsetMs(tz, date), local = new Date(date.getTime() + off);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - off);
}
export function startOfWeek(date = new Date(), tz = TZ) { // Monday
  const off = tzOffsetMs(tz, date), local = new Date(date.getTime() + off);
  const back = (local.getUTCDay() + 6) % 7;
  return new Date(startOfDay(date, tz).getTime() - back * 86400000);
}
export const startOfMonth = (date = new Date(), tz = TZ) => { const k = dayKey(date, tz); return startOfDay(new Date(`${k.slice(0, 8)}01T12:00:00Z`), tz); };
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** Next streak state after activity on `today`. A single missed day is forgiven by a freeze. */
export function nextStreak({ currentStreak = 0, longestStreak = 0, lastActiveDay = null, freezes = 1 }, today) {
  if (lastActiveDay === today) return { currentStreak, longestStreak, lastActiveDay, freezes, changed: false, usedFreeze: false };
  const gap = lastActiveDay ? daysBetween(lastActiveDay, today) : null;
  let streak = 1, used = false, f = freezes;
  if (gap === 1) streak = currentStreak + 1;
  else if (gap === 2 && f > 0) { streak = currentStreak + 1; f -= 1; used = true; }
  let earned = 0;
  if (streak > currentStreak && streak % 7 === 0 && f < 2) { f += 1; earned = 1; } // a new freeze every full week
  return { currentStreak: streak, longestStreak: Math.max(longestStreak, streak), lastActiveDay: today, freezes: f, changed: true, usedFreeze: used, freezeEarned: earned };
}
export const STREAK_BONUS = { 3: 15, 7: 40, 14: 80, 30: 250, 60: 500, 100: 1000 };

// ---- Quests (progress is counted from XpEvent rows, so there is no extra state) ----
export const QUESTS = [
  { id: 'd-checkin', period: 'day', title: 'Show up', desc: 'Open Tendrils today', metric: 'CHECKIN', goal: 1, xp: 3, icon: 'sun' },
  { id: 'd-tasks', period: 'day', title: 'Finish line', desc: 'Get 2 tasks approved today', metric: 'TASK_DONE', goal: 2, xp: 20, icon: 'check' },
  { id: 'd-talk', period: 'day', title: 'Keep it moving', desc: 'Leave 3 comments', metric: 'COMMENT', goal: 3, xp: 5, icon: 'chat' },
  { id: 'w-tasks', period: 'week', title: 'Delivery week', desc: 'Get 8 tasks approved this week', metric: 'TASK_DONE', goal: 8, xp: 60, icon: 'target' },
  { id: 'w-days', period: 'week', title: 'Regular', desc: 'Be active on 5 different days', metric: 'ACTIVE_DAYS', goal: 5, xp: 50, icon: 'cal' },
  { id: 'w-tickets', period: 'week', title: 'Ticket closer', desc: 'Close 2 tickets this week', metric: 'TICKET_CLOSED', goal: 2, xp: 50, icon: 'ticket' },
  { id: 'w-elite', period: 'week', title: 'Power week', desc: 'Get 15 tasks approved this week', metric: 'TASK_DONE', goal: 15, xp: 120, icon: 'rocket' },
  { id: 'w-perfect', period: 'week', title: 'Perfect week', desc: 'Be active all 7 days', metric: 'ACTIVE_DAYS', goal: 7, xp: 100, icon: 'flame' },
  { id: 'w-kudos', period: 'week', title: 'Cheerleader', desc: 'Give kudos to 2 teammates', metric: 'KUDOS_GIVEN', goal: 2, xp: 25, icon: 'heart' },
];

// ---- Badges. `stat` is a counter loaded by the service; unlocks when stats[stat] >= goal. ----
export const BADGES = [
  { key: 'first-steps', name: 'First steps', desc: 'Earn your first XP', icon: 'spark', stat: 'events', goal: 1 },
  { key: 'tasks-5', name: 'Getting going', desc: '5 tasks approved', icon: 'check', stat: 'TASK_DONE', goal: 5 },
  { key: 'tasks-25', name: 'Task slayer', desc: '25 tasks approved', icon: 'sword', stat: 'TASK_DONE', goal: 25 },
  { key: 'tasks-100', name: 'Unstoppable', desc: '100 tasks approved', icon: 'rocket', stat: 'TASK_DONE', goal: 100 },
  { key: 'tickets-10', name: 'Ticket closer', desc: '10 tickets closed', icon: 'ticket', stat: 'TICKET_CLOSED', goal: 10 },
  { key: 'tickets-50', name: 'Closer-in-chief', desc: '50 tickets closed', icon: 'crown', stat: 'TICKET_CLOSED', goal: 50 },
  { key: 'deadline-10', name: 'Deadline keeper', desc: 'Finish 10 tasks on time', icon: 'clock', stat: 'ON_TIME', goal: 10 },
  { key: 'streak-7', name: 'On fire', desc: '7-day streak', icon: 'flame', stat: 'streak', goal: 7 },
  { key: 'streak-30', name: 'Habit machine', desc: '30-day streak', icon: 'flame', stat: 'streak', goal: 30 },
  { key: 'voice-25', name: 'Team player', desc: '25 comments', icon: 'chat', stat: 'COMMENT', goal: 25 },
  { key: 'updates-10', name: 'Clear communicator', desc: 'Post 10 daily updates', icon: 'note', stat: 'DAILY_UPDATE', goal: 10 },
  { key: 'kudos-5', name: 'Cheerleader', desc: 'Give kudos 5 times', icon: 'heart', stat: 'KUDOS_GIVEN', goal: 5 },
  { key: 'loved-5', name: 'Fan favourite', desc: 'Receive kudos 5 times', icon: 'star', stat: 'KUDOS_RECEIVED', goal: 5 },
  { key: 'tasks-250', name: 'Delivery machine', desc: '250 tasks approved', icon: 'zap', stat: 'TASK_DONE', goal: 250 },
  { key: 'tasks-500', name: 'Legendary closer', desc: '500 tasks approved', icon: 'trophy', stat: 'TASK_DONE', goal: 500 },
  { key: 'tickets-100', name: 'Ticket legend', desc: '100 tickets closed', icon: 'trophy', stat: 'TICKET_CLOSED', goal: 100 },
  { key: 'deadline-50', name: 'Never late', desc: 'Finish 50 tasks on time', icon: 'clock', stat: 'ON_TIME', goal: 50 },
  { key: 'streak-60', name: 'Unbreakable', desc: '60-day streak', icon: 'flame', stat: 'streak', goal: 60 },
  { key: 'streak-100', name: 'Centurion', desc: '100-day streak', icon: 'crown', stat: 'streak', goal: 100 },
  { key: 'updates-50', name: 'Daily voice', desc: 'Post 50 daily updates', icon: 'note', stat: 'DAILY_UPDATE', goal: 50 },
  { key: 'level-5', name: 'Rising star', desc: 'Reach level 5', icon: 'star', stat: 'level', goal: 5 },
  { key: 'level-10', name: 'Veteran', desc: 'Reach level 10', icon: 'crown', stat: 'level', goal: 10 },
  { key: 'level-15', name: 'Elite', desc: 'Reach level 15', icon: 'star', stat: 'level', goal: 15 },
  { key: 'level-20', name: 'Hall of fame', desc: 'Reach level 20', icon: 'trophy', stat: 'level', goal: 20 },
];

/** Badges whose goal is met by `stats` and that are not owned yet. */
export const newlyEarned = (stats, owned = []) => BADGES.filter((b) => !owned.includes(b.key) && (stats[b.stat] || 0) >= b.goal);

export const ACTION_LABELS = {
  TASK_DONE: 'Task approved', SUBTASK_DONE: 'Subtask done', TASK_REVIEW: 'Sent work to review', ON_TIME: 'On-time delivery', EARLY: 'Early delivery',
  TICKET_CLOSED: 'Ticket closed', TICKET_COLLAB: 'Helped close a ticket', TICKET_CREATED: 'Raised a ticket', TASK_CREATED: 'Created a task',
  COMMENT: 'Comment', DAILY_UPDATE: 'Daily update', CHECKIN: 'Daily check-in', STREAK: 'Streak bonus', QUEST: 'Quest complete', BADGE: 'Badge unlocked',
  KUDOS_RECEIVED: 'Kudos received', KUDOS_GIVEN: 'Kudos given', BONUS: 'Bonus from admin',
};

/** Weekday ("Mon") and hour (0-23) in the game timezone. */
export function localParts(date = new Date(), tz = TZ) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', hour12: false }).formatToParts(date);
  const get = (t) => p.find((x) => x.type === t).value;
  return { weekday: get('weekday'), hour: Number(get('hour')) % 24 };
}
