import { AppError } from '../errors/AppError.js';

/** Pure product-review rules: no DB, no network (unit-tested in test/reviews.test.js). */

export const REVIEW_STATUSES = ['IN_REVIEW', 'APPROVED', 'CHANGES_REQUESTED', 'CANCELLED'];

/** Overall status from every reviewer's current decision. A withdrawn review stays withdrawn. */
export function computeStatus(decisions = [], current = 'IN_REVIEW') {
  if (current === 'CANCELLED') return 'CANCELLED';
  if (!decisions.length) return 'IN_REVIEW';
  if (decisions.includes('CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';
  if (decisions.every((d) => d === 'APPROVED')) return 'APPROVED';
  return 'IN_REVIEW';
}

/** Accept only http(s) links; add https:// when a bare domain is pasted. Returns [{ url, title }] (max 20, de-duplicated). */
export function normalizeLinks(input) {
  let list = input;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = list.split(/\s+/).filter(Boolean).map((url) => ({ url })); } }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const row = typeof raw === 'string' ? { url: raw } : raw || {};
    let url = String(row.url || '').trim();
    if (!url) continue;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
    let u;
    try { u = new URL(url); } catch { throw new AppError(`"${String(row.url).slice(0, 60)}" is not a valid link.`, 400, 'REVIEW_BAD_LINK'); }
    if (!['http:', 'https:'].includes(u.protocol)) throw new AppError('Only http and https links can be added.', 400, 'REVIEW_BAD_LINK');
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    out.push({ url: u.href, product: cleanProduct(row.product), title: String(row.title || '').trim().slice(0, 140) || u.hostname.replace(/^www\./, '') + (u.pathname.length > 1 ? u.pathname.slice(0, 40) : '') });
    if (out.length >= 20) break;
  }
  return out;
}

/** Product label on a link/file: trimmed, single-spaced, max 120 chars; null when empty. */
export const cleanProduct = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || null;

/** Per-file product labels sent next to the uploaded files (JSON array in the same order as the files). */
export function parseProducts(v) {
  let list = v;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { return []; } }
  return Array.isArray(list) ? list.map(cleanProduct) : [];
}

/** Distinct product names of one version's items, in first-seen order. */
export const distinctProducts = (items = [], version) => [...new Set(items.filter((i) => (version === undefined || i.version === version) && i.productName).map((i) => i.productName))];

/** 'YYYY-MM-DD' (or ISO) to a UTC-midnight Date; null for empty. */
export function parseDue(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : s);
  if (Number.isNaN(d.getTime())) throw new AppError('That due date is not valid.', 400, 'REVIEW_BAD_DUE');
  return d;
}
export const todayUtc = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())); };

export const jsonList = (v) => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== 'string' || !v) return [];
  try { const a = JSON.parse(v); return Array.isArray(a) ? a.map(String) : []; } catch { return v.split(',').map((x) => x.trim()).filter(Boolean); }
};

/** Every team a review is sent to (the list, plus the older single owner team). */
export const ownerTeamIdsOf = (r = {}) => [...new Set([...(r.ownerTeamIds || []), r.ownerTeamId].filter(Boolean))];
const inOwnerTeam = (r, myTeamIds = []) => ownerTeamIdsOf(r).some((t) => myTeamIds.includes(t));

/** Review numbers, like ticket keys: <CLIENT PREFIX>-R-0001. Prefix = first 3 letters of the client slug (same rule as tickets). */
export const reviewPrefix = (slug = '') => (String(slug).replace(/[^a-z0-9]/gi, '').slice(0, 3).toUpperCase() || 'GEN');
export const formatReviewKey = (prefix, n) => `${prefix}-R-${String(n).padStart(4, '0')}`;

/** Clean a list of team ids from the form: strings only, no blanks, no duplicates. */
export const cleanTeamIds = (v) => [...new Set(jsonList(v).map((x) => String(x).trim()).filter(Boolean))].slice(0, 12);

/** Who gets the "assigned / waiting for your team" email. A named responsible reviewer is told alone; with nobody named, every member of every chosen team is told. */
export function assignmentAudience({ responsibleId = null, teamStaff = [], requesterId = null } = {}) {
  if (responsibleId) return { kind: 'assigned', userIds: responsibleId === requesterId ? [] : [responsibleId] };
  return { kind: 'routed', userIds: [...new Set(teamStaff)].filter((id) => id && id !== requesterId) };
}

/** Requester, reviewers, admins, and anyone in a team the review is sent to. myTeamIds is optional, so old call sites behave as before. */
export const canSeeReview = (r, userId, isAdmin, myTeamIds = []) =>
  isAdmin || r.requesterId === userId || (r.reviewers || []).some((x) => x.userId === userId) || inOwnerTeam(r, myTeamIds);

/** Who may route the review or pick/replace the responsible reviewer: admins, the requester, and people in an owning team. */
export const canAssignReview = (r, { userId, isAdmin = false, myTeamIds = [] } = {}) =>
  Boolean(isAdmin || r.requesterId === userId || inOwnerTeam(r, myTeamIds));

/** Only admins and the requester may take the owning team away (a team member may hand it to another team, not remove it). */
export const canClearTeam = (r, { userId, isAdmin = false } = {}) => Boolean(isAdmin || r.requesterId === userId);

/** What happens next and who has to do it. Pure: the list rows and the detail header both show this text. */
export function pendingAction(r) {
  const nm = (x) => x?.user?.name || x?.user?.email || 'a reviewer';
  if (r.status === 'CANCELLED') return { code: 'WITHDRAWN', text: 'Withdrawn by the requester', by: null };
  if (r.status === 'APPROVED') {
    if (r.ticketId && !r.sharedWithClientAt) return { code: 'SHARE', text: 'Approved. Ready to share with the client', by: 'requester' };
    return { code: 'DONE', text: r.sharedWithClientAt ? 'Approved and shared with the client' : 'Approved', by: null };
  }
  if (r.status === 'CHANGES_REQUESTED') return { code: 'RESUBMIT', text: 'Waiting for the requester to send a new version', by: 'requester' };
  const reviewers = r.reviewers || [];
  if (!reviewers.length) return { code: 'ASSIGN', text: `Waiting for ${r.ownerTeamName || 'the team'} to choose a reviewer`, by: 'team' };
  const waiting = reviewers.filter((x) => x.decision === 'PENDING');
  const resp = waiting.find((x) => x.userId === r.responsibleId);
  if (resp) return { code: 'REVIEW', text: `Waiting for ${nm(resp)}${waiting.length > 1 ? ` and ${waiting.length - 1} more` : ''}`, by: 'reviewer' };
  if (waiting.length) return { code: 'REVIEW', text: `Waiting for ${waiting.slice(0, 2).map(nm).join(', ')}${waiting.length > 2 ? ` and ${waiting.length - 2} more` : ''}`, by: 'reviewer' };
  return { code: 'REVIEW', text: 'Waiting for a decision', by: 'reviewer' };
}

/** Threads: what can be replied to, how deep a thread goes, and who may edit. */
export const REPLYABLE_KINDS = ['COMMENT', 'APPROVED', 'CHANGES', 'VERSION'];
export const MAX_THREAD_DEPTH = 8;

/** Depth of a comment (0 = top level). byId: Map id -> { parentId }. Cycle-safe. */
export function commentDepth(id, byId) {
  let d = 0; const seen = new Set();
  for (let c = byId.get(id); c && c.parentId && !seen.has(c.parentId); c = byId.get(c.parentId)) { seen.add(c.parentId); d++; }
  return d;
}

/** Where a reply to `parent` is attached: the parent itself, or (past the depth cap) the parent's own parent so threads stay readable. */
export function replyTarget(parent, byId) {
  return commentDepth(parent.id, byId) >= MAX_THREAD_DEPTH - 1 && parent.parentId ? parent.parentId : parent.id;
}

/** Only the author edits, and only what they typed (not decisions or system rows), and not on a withdrawn review. */
export const canEditComment = (c, userId, status) => c.kind === 'COMMENT' && c.authorId === userId && status !== 'CANCELLED';

/** Client sharing is only for an approved review linked to an open, client-visible ticket of a client organisation. */
export function canShareWithClient({ status, ticket } = {}) {
  if (!ticket) return { ok: false, reason: 'Link a client ticket first.' };
  if (status !== 'APPROVED') return { ok: false, reason: 'Only an approved review can be shared with the client.' };
  if (ticket.organization?.type !== 'CLIENT' || ticket.visibility !== 'CLIENT') return { ok: false, reason: 'That ticket is not a client-visible ticket.' };
  if (ticket.status === 'CLOSED') return { ok: false, reason: 'That ticket is closed.' };
  return { ok: true, reason: null };
}

/** Default text of the client-visible ticket comment. The sender can edit it; internal notes and files are never added. */
export function clientShareBody({ title, version, products = [], links = [], note = '' } = {}) {
  const lines = [`Product review approved: ${title} (v${version})`];
  if (products.length) lines.push(`Products: ${products.join(', ')}`);
  if (note) lines.push('', note);
  if (links.length) lines.push('', 'Links:', ...links.map((l) => `${l.title && l.title !== l.url ? l.title + ': ' : ''}${l.url}`));
  return lines.join('\n');
}
