// Pure helpers for Reddit-style comment threads (ticket and task comments). No React, easy to test.

/** The same 8 emojis chat uses (the server accepts exactly these). */
export const QUICK = ["👍", "✅", "👀", "❤️", "🎉", "🙏", "😂", "❓"];

/** Add my reaction, or take it back if I already reacted. Also used to undo an optimistic update. */
export const toggleReaction = (list = [], emoji, uid) => {
  const g = list.find((x) => x.emoji === emoji);
  if (!g) return [...list, { emoji, userIds: [uid] }];
  const ids = g.userIds.includes(uid) ? g.userIds.filter((i) => i !== uid) : [...g.userIds, uid];
  return ids.length ? list.map((x) => (x.emoji === emoji ? { ...x, userIds: ids } : x)) : list.filter((x) => x.emoji !== emoji);
};

const asc = (a, b) => new Date(a.createdAt) - new Date(b.createdAt);

/**
 * Flat comments (each with an optional parentId) -> { tops, kids }.
 * tops: top-level comments, newest first (like the old list). kids: Map parentId -> replies, oldest first (read a thread top to bottom).
 * A reply whose parent is missing (deleted, or hidden from this viewer) becomes a top-level comment instead of vanishing.
 */
export function buildThread(comments = []) {
  const ids = new Set(comments.map((c) => c.id));
  const kids = new Map();
  const tops = [];
  for (const c of comments) {
    if (c.parentId && ids.has(c.parentId) && c.parentId !== c.id) kids.set(c.parentId, [...(kids.get(c.parentId) || []), c]);
    else tops.push(c);
  }
  for (const list of kids.values()) list.sort(asc);
  tops.sort((a, b) => asc(b, a));
  return { tops, kids };
}

/** How many replies sit under a comment, all levels together. */
export function countReplies(id, kids, seen = new Set()) {
  if (seen.has(id)) return 0;
  seen.add(id);
  return (kids.get(id) || []).reduce((n, k) => n + 1 + countReplies(k.id, kids, seen), 0);
}

/** Wording for "3 replies". */
export const repliesLabel = (n) => `${n} repl${n === 1 ? "y" : "ies"}`;
