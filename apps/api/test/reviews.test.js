import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStatus, normalizeLinks, parseDue, jsonList, canSeeReview, canAssignReview, canClearTeam, pendingAction, canShareWithClient,
  clientShareBody, cleanProduct, parseProducts, distinctProducts, canEditComment, commentDepth, replyTarget, MAX_THREAD_DEPTH,
  ownerTeamIdsOf, reviewPrefix, formatReviewKey, cleanTeamIds, assignmentAudience,
} from '../src/services/reviewRules.js';
import { PERMISSIONS, ROLE_PERMISSIONS } from '../src/rbac/permissions.js';

test('status: nobody decided yet is in review', () => {
  assert.equal(computeStatus(['PENDING', 'PENDING']), 'IN_REVIEW');
  assert.equal(computeStatus([]), 'IN_REVIEW');
});
test('status: all approved is approved, one approval is not enough', () => {
  assert.equal(computeStatus(['APPROVED', 'APPROVED']), 'APPROVED');
  assert.equal(computeStatus(['APPROVED', 'PENDING']), 'IN_REVIEW');
});
test('status: any change request wins immediately, even with approvals and pending', () => {
  assert.equal(computeStatus(['APPROVED', 'CHANGES_REQUESTED', 'PENDING']), 'CHANGES_REQUESTED');
});
test('status: a withdrawn review stays withdrawn', () => {
  assert.equal(computeStatus(['APPROVED'], 'CANCELLED'), 'CANCELLED');
});

test('links: adds https, trims, de-duplicates and names them', () => {
  const out = normalizeLinks([{ url: 'example.com/a' }, { url: 'https://example.com/a', title: 'dup' }, ' https://figma.com/file/x ']);
  assert.equal(out.length, 2);
  assert.equal(out[0].url, 'https://example.com/a');
  assert.ok(out[0].title.startsWith('example.com'));
});
test('links: javascript: and other schemes are rejected', () => {
  assert.throws(() => normalizeLinks([{ url: 'javascript:alert(1)' }]), /http and https/);
  assert.throws(() => normalizeLinks([{ url: 'ftp://x.com/a' }]), /http and https/);
});
test('links: accepts a JSON string (multipart field) and plain whitespace-separated text', () => {
  assert.equal(normalizeLinks('[{"url":"https://a.com","title":"A"}]')[0].title, 'A');
  assert.equal(normalizeLinks('https://a.com https://b.com').length, 2);
  assert.deepEqual(normalizeLinks(undefined), []);
});

test('due date: date-only is UTC midnight; garbage is rejected; empty is null', () => {
  assert.equal(parseDue('2026-12-01').toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(parseDue(''), null);
  assert.throws(() => parseDue('not-a-date'), /not valid/);
});
test('jsonList: JSON array, comma text, arrays and empty', () => {
  assert.deepEqual(jsonList('["a","b"]'), ['a', 'b']);
  assert.deepEqual(jsonList('a, b'), ['a', 'b']);
  assert.deepEqual(jsonList(['x']), ['x']);
  assert.deepEqual(jsonList(undefined), []);
});

test('visibility: requester, reviewers and admins only', () => {
  const r = { requesterId: 'u1', reviewers: [{ userId: 'u2' }] };
  assert.equal(canSeeReview(r, 'u1', false), true);
  assert.equal(canSeeReview(r, 'u2', false), true);
  assert.equal(canSeeReview(r, 'u3', false), false);
  assert.equal(canSeeReview(r, 'u3', true), true);
});

test('permission: staff can request reviews, clients cannot', () => {
  assert.ok(PERMISSIONS['review.request']);
  assert.ok(ROLE_PERMISSIONS.EMPLOYEE.includes('review.request'));
  assert.ok(ROLE_PERMISSIONS.PLATFORM_ADMIN.includes('review.request'));
  assert.ok(!ROLE_PERMISSIONS.CLIENT_MEMBER.includes('review.request'));
});

// ---- team ownership, responsible reviewer, products, pending action, client sharing ----
test('visibility: people in the owning team can see a review without being reviewers', () => {
  const r = { requesterId: 'u1', reviewers: [], ownerTeamId: 't1' };
  assert.equal(canSeeReview(r, 'u9', false, ['t1']), true);
  assert.equal(canSeeReview(r, 'u9', false, ['t2']), false);
  assert.equal(canSeeReview(r, 'u9', false), false);
  assert.equal(canSeeReview({ requesterId: 'u1', reviewers: [] }, 'u9', false, ['t1']), false, 'no owning team: team membership grants nothing');
});
test('assign: requester, admin and owning-team members only; clearing the team is requester/admin only', () => {
  const r = { requesterId: 'u1', ownerTeamId: 't1' };
  assert.equal(canAssignReview(r, { userId: 'u1' }), true);
  assert.equal(canAssignReview(r, { userId: 'u2', isAdmin: true }), true);
  assert.equal(canAssignReview(r, { userId: 'u3', myTeamIds: ['t1'] }), true);
  assert.equal(canAssignReview(r, { userId: 'u3', myTeamIds: ['t2'] }), false);
  assert.equal(canAssignReview({ requesterId: 'u1' }, { userId: 'u3', myTeamIds: ['t1'] }), false);
  assert.equal(canClearTeam(r, { userId: 'u3' }), false);
  assert.equal(canClearTeam(r, { userId: 'u1' }), true);
});
test('products: labels are cleaned and travel with links; file labels parse in order', () => {
  assert.equal(cleanProduct('  Oak   Sofa  '), 'Oak Sofa');
  assert.equal(cleanProduct('   '), null);
  assert.equal(normalizeLinks([{ url: 'https://a.com/x', product: ' Oak  Sofa ' }])[0].product, 'Oak Sofa');
  assert.equal(normalizeLinks(['https://a.com/y'])[0].product, null);
  assert.deepEqual(parseProducts('["A"," ","B"]'), ['A', null, 'B']);
  assert.deepEqual(parseProducts('nope'), []);
  const items = [{ version: 2, productName: 'A' }, { version: 2, productName: 'B' }, { version: 2, productName: 'A' }, { version: 1, productName: 'Old' }, { version: 2, productName: null }];
  assert.deepEqual(distinctProducts(items, 2), ['A', 'B']);
});
test('pending action: says what happens next and who has to do it', () => {
  const u = (id, name) => ({ userId: id, user: { name }, decision: 'PENDING' });
  assert.equal(pendingAction({ status: 'IN_REVIEW', reviewers: [], ownerTeamName: 'SEO' }).code, 'ASSIGN');
  assert.match(pendingAction({ status: 'IN_REVIEW', reviewers: [], ownerTeamName: 'SEO' }).text, /SEO/);
  const p = pendingAction({ status: 'IN_REVIEW', reviewers: [u('a', 'Asha'), u('b', 'Ben')], responsibleId: 'b' });
  assert.equal(p.code, 'REVIEW'); assert.match(p.text, /Ben and 1 more/);
  assert.equal(pendingAction({ status: 'CHANGES_REQUESTED', reviewers: [u('a', 'Asha')] }).by, 'requester');
  assert.equal(pendingAction({ status: 'APPROVED', reviewers: [] }).code, 'DONE');
  assert.equal(pendingAction({ status: 'APPROVED', reviewers: [], ticketId: 't' }).code, 'SHARE');
  assert.equal(pendingAction({ status: 'APPROVED', reviewers: [], ticketId: 't', sharedWithClientAt: new Date() }).code, 'DONE');
  assert.equal(pendingAction({ status: 'CANCELLED', reviewers: [] }).code, 'WITHDRAWN');
});
test('client sharing: approved + open client-visible ticket of a client org, nothing else', () => {
  const ticket = { status: 'OPEN', visibility: 'CLIENT', organization: { type: 'CLIENT' } };
  assert.equal(canShareWithClient({ status: 'APPROVED', ticket }).ok, true);
  assert.equal(canShareWithClient({ status: 'IN_REVIEW', ticket }).ok, false);
  assert.equal(canShareWithClient({ status: 'APPROVED' }).ok, false);
  assert.equal(canShareWithClient({ status: 'APPROVED', ticket: { ...ticket, visibility: 'INTERNAL' } }).ok, false);
  assert.equal(canShareWithClient({ status: 'APPROVED', ticket: { ...ticket, organization: { type: 'INTERNAL' } } }).ok, false);
  assert.equal(canShareWithClient({ status: 'APPROVED', ticket: { ...ticket, status: 'CLOSED' } }).ok, false);
});
test('client share text: title, products and links only (no internal notes or files)', () => {
  const t = clientShareBody({ title: 'Q4 range', version: 2, products: ['Oak Sofa', 'Pine Bed'], links: [{ url: 'https://a.com/x', title: 'Spec' }] });
  assert.match(t, /Q4 range \(v2\)/); assert.match(t, /Oak Sofa, Pine Bed/); assert.match(t, /Spec: https:\/\/a\.com\/x/);
});

test('comment edit: author only, own typed comments only, not on a withdrawn review', () => {
  const c = { kind: 'COMMENT', authorId: 'u1' };
  assert.equal(canEditComment(c, 'u1', 'IN_REVIEW'), true);
  assert.equal(canEditComment(c, 'u2', 'IN_REVIEW'), false);
  assert.equal(canEditComment({ kind: 'APPROVED', authorId: 'u1' }, 'u1', 'IN_REVIEW'), false);
  assert.equal(canEditComment({ kind: 'SYSTEM', authorId: 'u1' }, 'u1', 'IN_REVIEW'), false);
  assert.equal(canEditComment(c, 'u1', 'CANCELLED'), false);
});
test('threads: depth is counted up the parents and very deep replies attach one level up', () => {
  const m = new Map([['a', { id: 'a', parentId: null }]]);
  let prev = 'a';
  for (let i = 1; i <= MAX_THREAD_DEPTH + 2; i++) { m.set('c' + i, { id: 'c' + i, parentId: prev }); prev = 'c' + i; }
  assert.equal(commentDepth('a', m), 0);
  assert.equal(commentDepth('c3', m), 3);
  assert.equal(replyTarget(m.get('c2'), m), 'c2');
  const deep = 'c' + (MAX_THREAD_DEPTH - 1);
  assert.equal(replyTarget(m.get(deep), m), m.get(deep).parentId);
  assert.ok(commentDepth('x', new Map([['x', { id: 'x', parentId: 'x' }]])) <= 1, 'a self-referencing row still terminates');
});

test('review number: client prefix like tickets, zero padded', () => {
  assert.equal(reviewPrefix('sofabed'), 'SOF');
  assert.equal(reviewPrefix('jennihome'), 'JEN');
  assert.equal(reviewPrefix(''), 'GEN');
  assert.equal(formatReviewKey('SOF', 1), 'SOF-R-0001');
  assert.equal(formatReviewKey('SOF', 12345), 'SOF-R-12345');
});
test('teams: several owning teams, plus the older single owner team, without duplicates', () => {
  assert.deepEqual(ownerTeamIdsOf({ ownerTeamIds: ['a', 'b'], ownerTeamId: 'a' }), ['a', 'b']);
  assert.deepEqual(ownerTeamIdsOf({ ownerTeamId: 'x' }), ['x']);
  assert.deepEqual(ownerTeamIdsOf({}), []);
  assert.deepEqual(cleanTeamIds('["a","b","a"," "]'), ['a', 'b']);
  assert.deepEqual(cleanTeamIds(['a', '', 'b']), ['a', 'b']);
});
test('teams: anyone in any chosen team can see and assign the review', () => {
  const r = { requesterId: 'u1', ownerTeamIds: ['seo', 'it'], ownerTeamId: 'seo', reviewers: [] };
  assert.equal(canSeeReview(r, 'u9', false, ['it']), true);
  assert.equal(canSeeReview(r, 'u9', false, ['ads']), false);
  assert.equal(canAssignReview(r, { userId: 'u9', myTeamIds: ['it'] }), true);
  assert.equal(canAssignReview(r, { userId: 'u9', myTeamIds: ['ads'] }), false);
});
test('email audience: assigned person alone; no one assigned means every member of the chosen teams', () => {
  assert.deepEqual(assignmentAudience({ responsibleId: 'p1', teamStaff: ['p1', 'p2'], requesterId: 'u1' }), { kind: 'assigned', userIds: ['p1'] });
  assert.deepEqual(assignmentAudience({ responsibleId: null, teamStaff: ['p1', 'p2', 'p2', 'u1'], requesterId: 'u1' }), { kind: 'routed', userIds: ['p1', 'p2'] });
  assert.deepEqual(assignmentAudience({ responsibleId: 'u1', requesterId: 'u1' }), { kind: 'assigned', userIds: [] });
});
test('next step names every team while nobody is assigned', () => {
  const a = pendingAction({ status: 'IN_REVIEW', reviewers: [], ownerTeamName: 'SEO / IT' });
  assert.equal(a.code, 'ASSIGN');
  assert.match(a.text, /SEO \/ IT/);
});
