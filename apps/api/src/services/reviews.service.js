import { prisma } from '../db.js';
import { AppError } from '../errors/AppError.js';
import { REVIEW_STATUSES, computeStatus, normalizeLinks, parseDue, todayUtc, jsonList, canSeeReview, canAssignReview, canShareWithClient, pendingAction, distinctProducts } from './reviewRules.js';
import { notifyUser } from './activity.js';
import { groupReactions } from './chatLogic.js';
import { fireAndLog, sendReviewEmail } from './email.service.js';

/**
 * Product reviews: "please review this" requests with links / screenshots / files.
 * Pure rules sit on top (no DB, unit-tested). The API is always the authority; the web UI mirrors them for display.
 */

export { REVIEW_STATUSES, computeStatus, normalizeLinks, parseDue, todayUtc, jsonList, canSeeReview };

const STAFF_WHERE = { isActive: true, role: { in: ['PLATFORM_ADMIN', 'EMPLOYEE'] }, organization: { type: 'INTERNAL', isActive: true } };

const userSel = { select: { id: true, name: true, email: true } };

/** Active internal staff in any of the given teams. */
export async function peopleInTeams(teamIds = []) {
  if (!teamIds.length) return [];
  return prisma.user.findMany({
    where: { memberships: { some: { isActive: true, role: { in: ['PLATFORM_ADMIN', 'EMPLOYEE'] }, organization: { type: 'INTERNAL', isActive: true }, teamMemberships: { some: { teamId: { in: teamIds } } } } } },
    select: { id: true },
  });
}

/** Keep only active internal staff (clients never review). */
export async function staffOnly(userIds = []) {
  if (!userIds.length) return [];
  const rows = await prisma.user.findMany({
    where: { id: { in: userIds }, memberships: { some: { isActive: true, role: { in: ['PLATFORM_ADMIN', 'EMPLOYEE'] }, organization: { type: 'INTERNAL', isActive: true } } } },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** Everyone who should be a reviewer: chosen teams' people plus chosen individuals, never the requester. */
export async function resolveReviewers({ teamIds = [], userIds = [], requesterId }) {
  const fromTeams = (await peopleInTeams(teamIds)).map((u) => u.id);
  const all = await staffOnly([...new Set([...fromTeams, ...userIds])]);
  return all.filter((id) => id !== requesterId);
}

export const reviewInclude = {
  requester: userSel,
  items: { orderBy: [{ version: 'desc' }, { createdAt: 'asc' }] },
  reviewers: { include: { user: userSel }, orderBy: { createdAt: 'asc' } },
};

/** A team a review is routed from/to. Plain ids on the review, so the names are looked up here. */
export async function teamNames(ids = []) {
  const list = [...new Set(ids.filter(Boolean))];
  const rows = list.length ? await prisma.team.findMany({ where: { id: { in: list } }, select: { id: true, name: true } }) : [];
  return Object.fromEntries(rows.map((t) => [t.id, t]));
}

/** The linked client ticket, trimmed to what the review needs (null when it is gone). */
export async function linkedTicket(ticketId) {
  if (!ticketId) return null;
  return prisma.ticket.findUnique({ where: { id: ticketId }, select: { id: true, key: true, title: true, status: true, visibility: true, organization: { select: { id: true, name: true, type: true } } } });
}

/** Full payload for one viewer. `viewer` is { id, isAdmin, teamIds } (a bare user id still works). */
export async function loadReview(id, viewer) {
  const v = typeof viewer === 'string' ? { id: viewer } : viewer || {};
  const viewerId = v.id;
  const r = await prisma.productReview.findUnique({
    where: { id },
    include: { ...reviewInclude, comments: { orderBy: { createdAt: 'asc' }, include: { author: userSel, reactions: { orderBy: { createdAt: 'asc' } } } } },
  });
  if (!r) return null;
  const names = await teamNames([...r.teamIds, r.ownerTeamId, r.submitterTeamId]);
  const teams = r.teamIds.map((t) => names[t]).filter(Boolean);
  const mine = r.reviewers.find((x) => x.userId === viewerId);
  const ticket = await linkedTicket(r.ticketId);
  const base = shape(r, names);
  const isResponsible = !!r.responsibleId && r.responsibleId === viewerId;
  const share = canShareWithClient({ status: r.status, ticket });
  return {
    ...base, teams, comments: r.comments.map((c) => ({ ...c, reactions: groupReactions(c.reactions || []) })), ticket, isRequester: r.requesterId === viewerId, isReviewer: !!mine, isResponsible, myDecision: mine?.decision || null,
    inOwnerTeam: !!r.ownerTeamId && (v.teamIds || []).includes(r.ownerTeamId),
    canAssign: r.status !== 'CANCELLED' && canAssignReview(r, { userId: viewerId, isAdmin: v.isAdmin, myTeamIds: v.teamIds || [] }),
    canShare: share.ok && (r.requesterId === viewerId || isResponsible || !!v.isAdmin), shareBlockedReason: share.ok ? null : share.reason,
  };
}

/** List-row payload: counts instead of everything. */
export function shape(r, names = {}) {
  const reviewers = (r.reviewers || []).map((x) => ({ userId: x.userId, user: x.user, decision: x.decision, note: x.note, decidedAt: x.decidedAt, assigned: !!x.assigned }));
  const ownerTeam = r.ownerTeamId ? names[r.ownerTeamId] || null : null;
  const responsible = r.responsibleId ? reviewers.find((x) => x.userId === r.responsibleId)?.user || null : null;
  const items = (r.items || []).map(({ storageKey, ...i }) => i);
  return {
    id: r.id, title: r.title, description: r.description, status: r.status, version: r.version, dueDate: r.dueDate, teamIds: r.teamIds,
    requesterId: r.requesterId, requester: r.requester, createdAt: r.createdAt, updatedAt: r.updatedAt, lastRemindedAt: r.lastRemindedAt,
    ownerTeamId: r.ownerTeamId || null, ownerTeam, submitterTeamId: r.submitterTeamId || null, submitterTeam: r.submitterTeamId ? names[r.submitterTeamId] || null : null,
    responsibleId: r.responsibleId || null, responsible, ticketId: r.ticketId || null, sharedWithClientAt: r.sharedWithClientAt || null,
    products: distinctProducts(items, r.version),
    pendingAction: pendingAction({ ...r, reviewers, ownerTeamName: ownerTeam?.name }),
    items,
    reviewers,
    counts: { total: reviewers.length, approved: reviewers.filter((x) => x.decision === 'APPROVED').length, changes: reviewers.filter((x) => x.decision === 'CHANGES_REQUESTED').length, pending: reviewers.filter((x) => x.decision === 'PENDING').length },
  };
}


/** Re-derive and save the overall status after any decision/version/reviewer change. */
export async function refreshStatus(reviewId) {
  const r = await prisma.productReview.findUnique({ where: { id: reviewId }, include: { reviewers: true } });
  if (!r) return null;
  const status = computeStatus(r.reviewers.map((x) => x.decision), r.status);
  if (status !== r.status) await prisma.productReview.update({ where: { id: reviewId }, data: { status } });
  return { before: r.status, after: status, review: r };
}

const href = (id) => `/reviews?open=${id}`;

/** In-app notification + rich email for each person (never the actor). kind drives the email wording. */
export async function pingReview({ userIds, actorId, review, kind, note, items = [], title, body }) {
  const ids = [...new Set(userIds)].filter((id) => id && id !== actorId);
  if (!ids.length) return;
  const [users, actor] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }),
    actorId ? prisma.user.findUnique({ where: { id: actorId }, select: { name: true, email: true } }) : null,
  ]);
  for (const u of users) {
    try { await notifyUser({ userId: u.id, type: kind === 'reminder' ? 'DUE_SOON' : 'APPROVAL', title, body, href: href(review.id) }); } catch (e) { console.error('[review] in-app failed for', u.id, e.message); }
    if (kind !== 'comment' && u.email) {
      fireAndLog(sendReviewEmail({ to: u.email, name: u.name, kind, review, items, note, actorName: actor?.name || actor?.email, href: href(review.id) }));
    }
  }
}
export const reviewHref = href;

/** Active internal team or a clear error. */
export async function activeInternalTeam(id) {
  const t = id ? await prisma.team.findFirst({ where: { id, isActive: true, organization: { type: 'INTERNAL', isActive: true } }, select: { id: true, name: true } }) : null;
  if (!t) throw new AppError('Choose one of the internal teams.', 400, 'REVIEW_BAD_TEAM');
  return t;
}

/** The responsible reviewer must be active staff, not the requester, and (when the review has an owning team) a member of it. */
export async function assertResponsible({ userId, ownerTeamId, requesterId }) {
  if (userId === requesterId) throw new AppError('The person who asked for the review cannot be its reviewer.', 400, 'REVIEW_SELF_REVIEW');
  const ok = await prisma.user.findFirst({
    where: { id: userId, memberships: { some: { ...STAFF_WHERE, ...(ownerTeamId ? { teamMemberships: { some: { teamId: ownerTeamId } } } : {}) } } },
    select: { id: true, name: true, email: true },
  });
  if (!ok) throw new AppError(ownerTeamId ? 'The responsible reviewer must be an active member of the owning team.' : 'The responsible reviewer must be active staff.', 400, 'REVIEW_BAD_RESPONSIBLE');
  return ok;
}

/** Active staff of one team (for "tell the team it is waiting for a reviewer"). */
export const teamStaffIds = async (teamId) => (await peopleInTeams([teamId])).map((u) => u.id);
