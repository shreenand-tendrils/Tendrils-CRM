// Threaded replies, author edits and emoji reactions for ticket and task comments (the `Comment` table).
// Same rules the product-review conversation already uses (reviewRules.js), so every thread behaves the same everywhere.
import { AppError } from '../errors/AppError.js';
import { REACTION_EMOJIS, groupReactions } from './chatLogic.js';
import { replyTarget } from './reviewRules.js';

/** Load a comment's reactions together with it. */
export const reactionInclude = { reactions: { select: { userId: true, emoji: true }, orderBy: { createdAt: 'asc' } } };

/** Raw reaction rows -> [{ emoji, userIds }], the shape the screens use. */
export const shapeComment = (c) => (c ? { ...c, reactions: groupReactions(c.reactions || []) } : c);

/** Only the person who wrote a comment edits it. */
export const canEditThreadComment = (c, userId) => !!c && !!userId && c.authorId === userId;

/** A reply to an internal note is itself internal, so nothing said inside an internal thread can reach a client. */
export const replyVisibility = (parentVisibility, wanted) => (parentVisibility === 'INTERNAL' ? 'INTERNAL' : wanted);

/**
 * Find the comment being replied to (it must belong to this ticket/task and be visible to the person replying) and work out where
 * the reply attaches: very deep threads attach one level up so they stay readable.
 * `where` is { ticketId } or { taskId }.
 */
export async function resolveParent(db, { where, parentId, canSeeInternal = true }) {
  const all = await db.comment.findMany({ where, select: { id: true, parentId: true, authorId: true, visibility: true } });
  const parent = all.find((c) => c.id === parentId);
  if (!parent || (!canSeeInternal && parent.visibility === 'INTERNAL')) throw new AppError('You can only reply to a comment on this page.', 400, 'COMMENT_BAD_PARENT');
  return { parent, parentId: replyTarget(parent, new Map(all.map((c) => [c.id, c]))) };
}

/** Add my reaction, or take it back if I already reacted. Returns the comment's reactions in the grouped shape. */
export async function toggleCommentReaction(db, { commentId, userId, emoji }) {
  if (!REACTION_EMOJIS.includes(emoji)) throw new AppError('That reaction is not available.', 400, 'REACTION_NOT_ALLOWED');
  const key = { commentId, userId, emoji };
  const had = await db.commentReaction.findUnique({ where: { commentId_userId_emoji: key } });
  if (had) await db.commentReaction.delete({ where: { commentId_userId_emoji: key } });
  else { try { await db.commentReaction.create({ data: key }); } catch (e) { if (e?.code !== 'P2002') throw e; } } // a double tap races to the same row: fine
  const rows = await db.commentReaction.findMany({ where: { commentId }, orderBy: { createdAt: 'asc' } });
  return { id: commentId, reactions: groupReactions(rows) };
}

/** Which of these mentioned people are new in an edit? (Their "@Name" was not in the old text.) */
export const newMentions = (oldBody = '', users = []) => users.filter((u) => !String(oldBody).includes(`@${u.name || u.email || 'Teammate'}`));
