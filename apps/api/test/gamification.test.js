import test from 'node:test';
import assert from 'node:assert/strict';
import { levelFromXp, levelInfo, levelStart, nextStreak, timelinessBonus, newlyEarned, startOfWeek, startOfDay, dayKey, POINTS, priorityPoints, BADGES, QUESTS } from '../src/services/gamificationRules.js';

test('levels follow 50·n·(n−1) XP and never go below 1', () => {
  assert.equal(levelFromXp(-5), 1);
  assert.equal(levelFromXp(0), 1);
  assert.equal(levelFromXp(99), 1);
  assert.equal(levelFromXp(100), 2);
  assert.equal(levelFromXp(299), 2);
  assert.equal(levelFromXp(300), 3);
  assert.equal(levelFromXp(1000), 5);
  for (let n = 1; n < 30; n++) assert.equal(levelFromXp(levelStart(n)), n);
  const i = levelInfo(450);
  assert.equal(i.level, 3);
  assert.equal(i.into, 150);
  assert.equal(i.pct, 50);
});

test('priority decides task points, unknown priority falls back to MEDIUM', () => {
  assert.equal(priorityPoints(POINTS.TASK_DONE, 'URGENT'), 35);
  assert.equal(priorityPoints(POINTS.TASK_DONE, 'LOW'), 10);
  assert.equal(priorityPoints(POINTS.TASK_DONE, 'nope'), 15);
  assert.equal(priorityPoints(3, 'HIGH'), 3);
});

test('on-time bonus: none without a due date, none when late, extra when a day early', () => {
  const due = '2026-11-30T00:00:00.000Z';
  assert.equal(timelinessBonus({ dueDate: null, completedAt: new Date() }).bonus, 0);
  assert.equal(timelinessBonus({ dueDate: due, completedAt: '2026-12-02T10:00:00Z' }).bonus, 0);
  assert.deepEqual(timelinessBonus({ dueDate: due, completedAt: '2026-11-30T20:00:00Z' }), { onTime: true, early: false, bonus: 10 }); // date-only due date lasts the whole day
  assert.deepEqual(timelinessBonus({ dueDate: due, completedAt: '2026-11-28T09:00:00Z' }), { onTime: true, early: true, bonus: 15 });
});

test('streak: same day no change, next day +1, one missed day uses a freeze, longer gap resets', () => {
  const base = { currentStreak: 4, longestStreak: 9, lastActiveDay: '2026-11-10', freezes: 1 };
  assert.equal(nextStreak(base, '2026-11-10').changed, false);
  assert.equal(nextStreak(base, '2026-11-11').currentStreak, 5);
  const frozen = nextStreak(base, '2026-11-12');
  assert.equal(frozen.currentStreak, 5);
  assert.equal(frozen.freezes, 0);
  assert.equal(frozen.usedFreeze, true);
  assert.equal(nextStreak({ ...base, freezes: 0 }, '2026-11-12').currentStreak, 1);
  assert.equal(nextStreak(base, '2026-11-20').currentStreak, 1);
  assert.equal(nextStreak(base, '2026-11-20').longestStreak, 9);
  assert.equal(nextStreak({ currentStreak: 0, longestStreak: 0, lastActiveDay: null, freezes: 1 }, '2026-11-11').currentStreak, 1);
});

test('a full week of streak earns a freeze, capped at 2', () => {
  assert.equal(nextStreak({ currentStreak: 6, longestStreak: 6, lastActiveDay: '2026-11-10', freezes: 0 }, '2026-11-11').freezes, 1);
  assert.equal(nextStreak({ currentStreak: 6, longestStreak: 6, lastActiveDay: '2026-11-10', freezes: 2 }, '2026-11-11').freezes, 2);
});

test('badges unlock once, from the right stat', () => {
  const got = newlyEarned({ events: 3, TASK_DONE: 5, streak: 7, level: 2 }, ['first-steps']).map((b) => b.key);
  assert.deepEqual(got.sort(), ['streak-7', 'tasks-5']);
  assert.deepEqual(newlyEarned({ events: 0 }, []), []);
  assert.equal(new Set(BADGES.map((b) => b.key)).size, BADGES.length);
  assert.equal(new Set(QUESTS.map((q) => q.id)).size, QUESTS.length);
});

test('day and week boundaries are in the configured timezone (IST): week starts Monday', () => {
  const sun = new Date('2026-11-29T10:00:00Z'); // Sunday
  assert.equal(dayKey(new Date('2026-11-29T20:00:00Z'), 'Asia/Kolkata'), '2026-11-30'); // already Monday in India
  assert.equal(startOfDay(sun, 'Asia/Kolkata').toISOString(), '2026-11-28T18:30:00.000Z');
  assert.equal(startOfWeek(sun, 'Asia/Kolkata').toISOString(), '2026-11-22T18:30:00.000Z'); // Mon 23 Nov 00:00 IST
  assert.equal(startOfWeek(new Date('2026-11-23T01:00:00Z'), 'UTC').toISOString(), '2026-11-23T00:00:00.000Z');
});
