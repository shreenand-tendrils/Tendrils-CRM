// Pure helpers for `npm run backfill:xp`: turn work that was already approved/closed into XP events,
// using the SAME dedupe keys as the live hooks, so running it twice (or alongside live use) never double-pays.
import { POINTS, priorityPoints, timelinessBonus, dayKey } from './gamificationRules.js';

const clip = (s, n = 60) => (String(s || '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ''));

export function eventsFromTask(task, staff) {
  if (task.autoCreated || !task.completedAt) return [];
  const ids = [...new Set([...(task.assignees || []).map((a) => a.userId), task.assigneeId].filter((u) => u && staff.has(u)))];
  const at = new Date(task.completedAt), tl = timelinessBonus({ dueDate: task.dueDate, completedAt: at }), title = clip(task.title), out = [];
  for (const u of ids) {
    const base = { userId: u, refType: 'task', refId: task.id, createdAt: at };
    if (task.parentId) { out.push({ ...base, action: 'SUBTASK_DONE', points: POINTS.SUBTASK_DONE, label: `Subtask done: ${title}`, dedupeKey: `task-done:${task.id}:${u}` }); continue; }
    out.push({ ...base, action: 'TASK_DONE', points: priorityPoints(POINTS.TASK_DONE, task.priority), label: `Task approved: ${title}`, dedupeKey: `task-done:${task.id}:${u}` });
    if (tl.onTime) out.push({ ...base, action: 'ON_TIME', points: POINTS.ON_TIME, label: `On time: ${title}`, dedupeKey: `task-ontime:${task.id}:${u}` });
    if (tl.early) out.push({ ...base, action: 'EARLY', points: POINTS.EARLY, label: `A day early: ${title}`, dedupeKey: `task-early:${task.id}:${u}` });
  }
  return out;
}

export function eventsFromTicket(t, staff) {
  if (!t.closedAt) return [];
  const at = new Date(t.closedAt), tl = timelinessBonus({ dueDate: t.dueDate, completedAt: at }), out = [];
  const base = { refType: 'ticket', refId: t.id, createdAt: at };
  if (t.assigneeId && staff.has(t.assigneeId)) {
    out.push({ ...base, userId: t.assigneeId, action: 'TICKET_CLOSED', points: priorityPoints(POINTS.TICKET_CLOSED, t.priority), label: `${t.key} closed`, dedupeKey: `ticket-closed:${t.id}:${t.assigneeId}` });
    if (tl.onTime) out.push({ ...base, userId: t.assigneeId, action: 'ON_TIME', points: POINTS.ON_TIME, label: `On time: ${t.key}`, dedupeKey: `ticket-ontime:${t.id}:${t.assigneeId}` });
  }
  for (const c of t.collaborators || []) {
    if (c.userId !== t.assigneeId && staff.has(c.userId)) out.push({ ...base, userId: c.userId, action: 'TICKET_COLLAB', points: POINTS.TICKET_COLLAB, label: `Helped close ${t.key}`, dedupeKey: `ticket-collab:${t.id}:${c.userId}` });
  }
  return out;
}

/** Longest run, and the run that is still alive today/yesterday, from a list of active dates. */
export function streaksFromDays(dates, today = dayKey()) {
  const days = [...new Set(dates.map((d) => dayKey(new Date(d))))].sort();
  if (!days.length) return { current: 0, longest: 0, last: null };
  const diff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  let longest = 1, run = 1;
  for (let i = 1; i < days.length; i++) { run = diff(days[i - 1], days[i]) === 1 ? run + 1 : 1; longest = Math.max(longest, run); }
  const last = days[days.length - 1];
  return { current: diff(last, today) <= 1 ? run : 0, longest, last };
}
