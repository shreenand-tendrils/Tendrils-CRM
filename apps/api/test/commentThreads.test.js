import test from 'node:test';
import assert from 'node:assert/strict';
import { shapeComment, canEditThreadComment, replyVisibility, resolveParent, toggleCommentReaction, newMentions } from '../src/services/commentThreads.js';
import { MAX_THREAD_DEPTH } from '../src/services/reviewRules.js';

// A tiny in-memory stand-in for the two tables these helpers touch.
function fakeDb(comments = []) {
  const reactions = [];
  return {
    comment: { findMany: async ({ where }) => comments.filter((c) => (where.ticketId ? c.ticketId === where.ticketId : c.taskId === where.taskId)) },
    commentReaction: {
      findUnique: async ({ where: { commentId_userId_emoji: k } }) => reactions.find((r) => r.commentId === k.commentId && r.userId === k.userId && r.emoji === k.emoji) || null,
      create: async ({ data }) => { reactions.push({ ...data }); return data; },
      delete: async ({ where: { commentId_userId_emoji: k } }) => { const i = reactions.findIndex((r) => r.commentId === k.commentId && r.userId === k.userId && r.emoji === k.emoji); reactions.splice(i, 1); },
      findMany: async ({ where }) => reactions.filter((r) => r.commentId === where.commentId),
    },
  };
}

test('only the author edits a comment', () => {
  assert.equal(canEditThreadComment({ authorId: 'a' }, 'a'), true);
  assert.equal(canEditThreadComment({ authorId: 'a' }, 'b'), false);
  assert.equal(canEditThreadComment(null, 'a'), false);
  assert.equal(canEditThreadComment({ authorId: 'a' }, undefined), false);
});

test('a reply to an internal note stays internal; otherwise the chosen visibility is kept', () => {
  assert.equal(replyVisibility('INTERNAL', 'CLIENT'), 'INTERNAL');
  assert.equal(replyVisibility('CLIENT', 'INTERNAL'), 'INTERNAL');
  assert.equal(replyVisibility('CLIENT', 'CLIENT'), 'CLIENT');
});

test('reactions come back grouped per emoji', () => {
  const out = shapeComment({ id: 'c', reactions: [{ userId: 'u1', emoji: '👍' }, { userId: 'u2', emoji: '👍' }, { userId: 'u1', emoji: '🎉' }] });
  assert.deepEqual(out.reactions, [{ emoji: '👍', userIds: ['u1', 'u2'] }, { emoji: '🎉', userIds: ['u1'] }]);
  assert.deepEqual(shapeComment({ id: 'c' }).reactions, []);
});

test('reply parent: must be on the same record, and clients never reach an internal note', async () => {
  const db = fakeDb([
    { id: 'p', ticketId: 't1', parentId: null, authorId: 'a', visibility: 'CLIENT' },
    { id: 'n', ticketId: 't1', parentId: null, authorId: 'a', visibility: 'INTERNAL' },
    { id: 'x', ticketId: 't2', parentId: null, authorId: 'a', visibility: 'CLIENT' },
  ]);
  const ok = await resolveParent(db, { where: { ticketId: 't1' }, parentId: 'p' });
  assert.equal(ok.parentId, 'p'); assert.equal(ok.parent.authorId, 'a');
  await assert.rejects(resolveParent(db, { where: { ticketId: 't1' }, parentId: 'x' }), /reply to a comment/);
  await assert.rejects(resolveParent(db, { where: { ticketId: 't1' }, parentId: 'missing' }), /reply to a comment/);
  await assert.rejects(resolveParent(db, { where: { ticketId: 't1' }, parentId: 'n', canSeeInternal: false }), /reply to a comment/);
  assert.equal((await resolveParent(db, { where: { ticketId: 't1' }, parentId: 'n', canSeeInternal: true })).parentId, 'n');
});

test('very deep threads attach one level up so they stay readable', async () => {
  const chain = Array.from({ length: MAX_THREAD_DEPTH + 2 }, (_, i) => ({ id: `c${i}`, taskId: 'k', parentId: i ? `c${i - 1}` : null, authorId: 'a', visibility: 'INTERNAL' }));
  const deepest = chain[chain.length - 1];
  const { parentId } = await resolveParent(fakeDb(chain), { where: { taskId: 'k' }, parentId: deepest.id });
  assert.equal(parentId, deepest.parentId);
  const shallow = await resolveParent(fakeDb(chain), { where: { taskId: 'k' }, parentId: 'c1' });
  assert.equal(shallow.parentId, 'c1');
});

test('toggling a reaction adds it, then takes it back; unknown emoji are refused', async () => {
  const db = fakeDb();
  let r = await toggleCommentReaction(db, { commentId: 'c', userId: 'u1', emoji: '👍' });
  assert.deepEqual(r.reactions, [{ emoji: '👍', userIds: ['u1'] }]);
  r = await toggleCommentReaction(db, { commentId: 'c', userId: 'u2', emoji: '👍' });
  assert.deepEqual(r.reactions, [{ emoji: '👍', userIds: ['u1', 'u2'] }]);
  r = await toggleCommentReaction(db, { commentId: 'c', userId: 'u1', emoji: '👍' });
  assert.deepEqual(r.reactions, [{ emoji: '👍', userIds: ['u2'] }]);
  await assert.rejects(toggleCommentReaction(db, { commentId: 'c', userId: 'u1', emoji: '💩' }), /not available/);
});

test('edit mentions: only people not already @-mentioned in the old text are new', () => {
  const users = [{ id: '1', name: 'Asha Rao' }, { id: '2', name: 'Dev Patel' }, { id: '3', email: 'noname@x.com' }];
  assert.deepEqual(newMentions('hi @Asha Rao please look', users).map((u) => u.id), ['2', '3']);
  assert.deepEqual(newMentions('', users).map((u) => u.id), ['1', '2', '3']);
  assert.deepEqual(newMentions('@noname@x.com @Dev Patel @Asha Rao', users), []);
});
