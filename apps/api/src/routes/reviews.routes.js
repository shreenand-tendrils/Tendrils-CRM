import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { prisma } from '../db.js';
import { env } from '../config/env.js';
import { requireInternal, requirePermission, internalTeamIds, ctxOf } from '../middleware/index.js';
import { AppError } from '../errors/AppError.js';
import { diskStorage, storagePath, discard } from '../services/storage.js';
import { logActivity } from '../services/activity.js';
import { addTicketComment } from '../services/index.js';
import { loadVisibleTicket } from '../services/tickets.service.js';
import {
  computeStatus, normalizeLinks, parseDue, todayUtc, jsonList, resolveReviewers, reviewInclude, loadReview, shape,
  canSeeReview, refreshStatus, pingReview, teamNames, linkedTicket, activeInternalTeams, assertResponsible, teamStaffIds, orgNames, activeClient, allocateReviewKey,
} from '../services/reviews.service.js';
import { REACTION_EMOJIS, groupReactions } from '../services/chatLogic.js';
import { REPLYABLE_KINDS, replyTarget, canEditComment, parseProducts, cleanProduct, canAssignReview, canClearTeam, canShareWithClient, clientShareBody, distinctProducts, ownerTeamIdsOf, cleanTeamIds, assignmentAudience } from '../services/reviewRules.js';

const router = Router();
router.use('/reviews', requireInternal); // product reviews are staff-only

const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.heic', '.heif', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.xlsm', '.ppt', '.pptx', '.csv', '.txt', '.md', '.zip', '.fig', '.mp4', '.mov']);
const upload = multer({
  storage: multer.diskStorage(diskStorage('reviews')),
  limits: { fileSize: env.maxUploadBytes, files: 12 },
  fileFilter: (_r, f, cb) => (ALLOWED_EXT.has(path.extname(f.originalname || '').toLowerCase()) ? cb(null, true) : cb(new AppError(`"${f.originalname}" is a file type that is not allowed.`, 415, 'REVIEW_FILE_TYPE'))),
});
const files = upload.array('files', 12);
const withFiles = (req, res, next) => files(req, res, (err) => (err ? next(err instanceof multer.MulterError ? new AppError(err.code === 'LIMIT_FILE_SIZE' ? `A file is larger than ${Math.round(env.maxUploadBytes / 1048576)} MB.` : err.message, 400) : err) : next()));

const isAdmin = (req) => req.can('admin.view');
const me = (req) => req.currentUser.id;
const cleanText = (v, max) => String(v ?? '').trim().slice(0, max);
const myTeams = (req) => internalTeamIds(req);
const viewerOf = (req) => ({ id: me(req), isAdmin: isAdmin(req), teamIds: myTeams(req) });
const personName = (u) => u?.name || u?.email || 'Someone';

/** Teams of the signed-in person that are internal teams (a person who is also a client may sit in client-side teams too). */
async function myInternalTeamIds(req) {
  const ids = myTeams(req);
  if (!ids.length) return [];
  return (await prisma.team.findMany({ where: { id: { in: ids }, isActive: true, organization: { type: 'INTERNAL' } }, select: { id: true } })).map((t) => t.id);
}

/** Timeline rows for one action. createdAt is spaced by 1 ms so rows written together keep their order. */
const rlog = (req, r, action, summary, metadata) => logActivity({ actorId: me(req), organizationId: null, entityType: 'ProductReview', entityId: r.id, action, summary: `${summary}: ${r.key ? r.key + ' ' : ''}${r.title}`, metadata });
const eventRows = (reviewId, authorId, version, events) => {
  const base = Date.now();
  return events.map((e, i) => ({ reviewId, authorId, version, kind: e.kind, body: e.body, createdAt: new Date(base + i) }));
};

/** A ticket that may be linked for client approval: one this person can open (existing ticket access), client-visible, client org, not closed. */
async function assertClientTicket(req, ticketId, organizationId = null) {
  await loadVisibleTicket(ctxOf(req), ticketId); // same access rule as the ticket itself: unknown or hidden tickets are a 404
  const t = await linkedTicket(ticketId);
  if (!t || t.organization?.type !== 'CLIENT' || t.visibility !== 'CLIENT' || t.status === 'CLOSED') throw new AppError('Link an open client ticket that the client can see.', 400, 'REVIEW_BAD_TICKET');
  if (organizationId && t.organization?.id !== organizationId) throw new AppError('That ticket belongs to a different client than this review.', 400, 'REVIEW_TICKET_CLIENT_MISMATCH');
  return t;
}

async function itemRows({ reviewId, version, addedById, links, uploaded, fileProducts = [] }) {
  return [
    ...links.map((l) => ({ reviewId, version, addedById, kind: 'LINK', productName: l.product || null, title: l.title, url: l.url })),
    ...uploaded.map((f, i) => ({ reviewId, version, addedById, kind: 'FILE', productName: fileProducts[i] || null, title: path.basename(f.originalname).slice(0, 200), originalName: path.basename(f.originalname).slice(0, 255), storageKey: f.filename, mimeType: f.mimetype, size: f.size })),
  ];
}
const discardAll = (list = []) => Promise.all(list.map((f) => discard(f).catch(() => {})));

async function mustLoad(req, id, { requester = false } = {}) {
  const r = await prisma.productReview.findUnique({ where: { id }, include: { reviewers: true } });
  if (!r || !canSeeReview(r, me(req), isAdmin(req), myTeams(req))) throw new AppError('Review not found', 404);
  if (requester && r.requesterId !== me(req)) throw new AppError('Only the person who asked for this review can do that.', 403, 'REVIEW_REQUESTER_ONLY');
  return r;
}

// People and teams the "new review" form can choose from.
router.get('/reviews/people', async (req, res) => {
  const [teams, users, clients] = await Promise.all([
    prisma.team.findMany({
      where: { isActive: true, organization: { type: 'INTERNAL' } }, orderBy: { name: 'asc' },
      select: { id: true, name: true, members: { select: { membership: { select: { userId: true, isActive: true } } } } },
    }),
    prisma.user.findMany({
      where: { memberships: { some: { isActive: true, role: { in: ['PLATFORM_ADMIN', 'EMPLOYEE'] }, organization: { type: 'INTERNAL', isActive: true } } } },
      orderBy: { name: 'asc' }, select: { id: true, name: true, email: true },
    }),
    prisma.organization.findMany({ where: { type: 'CLIENT', isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, slug: true } }),
  ]);
  res.json({
    users, clients, myTeamIds: myTeams(req),
    teams: teams.map((t) => ({ id: t.id, name: t.name, userIds: t.members.filter((m) => m.membership.isActive).map((m) => m.membership.userId) })),
  });
});

// All reviews I can see: ones I asked for, ones waiting on me, and (admins) everything.
router.get('/reviews', async (req, res) => {
  const teamIds = myTeams(req);
  const where = isAdmin(req) ? {} : { OR: [{ requesterId: me(req) }, { reviewers: { some: { userId: me(req) } } }, ...(teamIds.length ? [{ ownerTeamId: { in: teamIds } }, { ownerTeamIds: { hasSome: teamIds } }] : [])] };
  const rows = await prisma.productReview.findMany({ where, include: { requester: reviewInclude.requester, reviewers: reviewInclude.reviewers, items: { select: { id: true, version: true, kind: true, productName: true } } }, orderBy: { updatedAt: 'desc' }, take: 300 });
  const names = await teamNames(rows.flatMap((r) => [...ownerTeamIdsOf(r), r.submitterTeamId]));
  const orgs = await orgNames(rows.map((r) => r.organizationId));
  res.json(rows.map((r) => ({
    ...shape(r, names, orgs), itemCount: r.items.filter((i) => i.version === r.version).length, isRequester: r.requesterId === me(req),
    forMyTeam: ownerTeamIdsOf(r).some((t) => teamIds.includes(t)), isResponsible: !!r.responsibleId && r.responsibleId === me(req),
    myDecision: r.reviewers.find((x) => x.userId === me(req))?.decision || null,
  })));
});

router.post('/reviews', requirePermission('review.request'), withFiles, async (req, res) => {
  const uploaded = req.files || [];
  try {
    const title = cleanText(req.body.title, 160);
    if (!title) throw new AppError('Give the review a title.', 400);
    const links = normalizeLinks(req.body.links);
    if (!links.length && !uploaded.length) throw new AppError('Add at least one link or file to review.', 400, 'REVIEW_EMPTY');
    const dueDate = parseDue(req.body.dueDate);
    if (dueDate && dueDate < todayUtc()) throw new AppError('The due date cannot be in the past.', 400, 'REVIEW_BAD_DUE');

    // Client: required (it decides the review number, like a ticket). A linked client ticket can supply it.
    const ticketId = cleanText(req.body.ticketId, 60) || null;
    let organizationId = cleanText(req.body.organizationId, 60) || null;
    const ticket = ticketId ? await assertClientTicket(req, ticketId, organizationId) : null;
    if (!organizationId && ticket) organizationId = ticket.organization.id;
    const client = await activeClient(organizationId);

    const teamIds = jsonList(req.body.teamIds);
    const reviewerIds = await resolveReviewers({ teamIds, userIds: jsonList(req.body.reviewerIds), requesterId: me(req) });

    // Handling teams: one or many. Nobody becomes a reviewer just by being in a team; the team (or the named person) picks it up.
    const ownerTeams = await activeInternalTeams(cleanTeamIds(req.body.ownerTeamIds ?? req.body.ownerTeamId));
    const ownerTeamIds = ownerTeams.map((t) => t.id);
    const responsibleId = cleanText(req.body.responsibleId, 60) || null;
    if (responsibleId) await assertResponsible({ userId: responsibleId, ownerTeamIds, requesterId: me(req) });
    if (!reviewerIds.length && !ownerTeams.length && !responsibleId) throw new AppError('Choose a team or at least one reviewer (someone other than you).', 400, 'REVIEW_NO_REVIEWERS');

    // Submitter team: one of the requester's own internal teams (picked, or the only one they have).
    const mine = await myInternalTeamIds(req);
    let submitterTeamId = cleanText(req.body.submitterTeamId, 60) || null;
    if (submitterTeamId && !mine.includes(submitterTeamId)) throw new AppError('You can only submit on behalf of a team you belong to.', 400, 'REVIEW_BAD_SUBMITTER_TEAM');
    if (!submitterTeamId && mine.length === 1) submitterTeamId = mine[0];

    const slots = [...reviewerIds.map((userId) => ({ userId, assigned: false })), ...(responsibleId && !reviewerIds.includes(responsibleId) ? [{ userId: responsibleId, assigned: true }] : [])];
    const responsibleUser = responsibleId ? await prisma.user.findUnique({ where: { id: responsibleId }, select: { name: true, email: true } }) : null;
    const teamLabel = ownerTeams.map((t) => t.name).join(', ');
    const review = await prisma.$transaction(async (tx) => {
      const key = await allocateReviewKey(tx, client);
      const created = await tx.productReview.create({ data: { key, organizationId: client.id, title, description: cleanText(req.body.description, 4000) || null, dueDate, requesterId: me(req), teamIds, ownerTeamId: ownerTeamIds[0] || null, ownerTeamIds, submitterTeamId, responsibleId, ticketId: ticket?.id || null, reviewers: { create: slots } } });
      await tx.productReviewItem.createMany({ data: await itemRows({ reviewId: created.id, version: 1, addedById: me(req), links, uploaded, fileProducts: parseProducts(req.body.fileProducts) }) });
      await tx.productReviewComment.createMany({ data: eventRows(created.id, me(req), 1, [
        { kind: 'SYSTEM', body: `Asked for a review (${key}) for ${client.name}` },
        ...(ownerTeams.length ? [{ kind: 'ROUTED', body: `Sent to the ${teamLabel} team${ownerTeams.length > 1 ? 's' : ''}` }] : []),
        ...(responsibleUser ? [{ kind: 'ASSIGNED', body: `${personName(responsibleUser)} is responsible for reviewing` }] : []),
        ...(ticket ? [{ kind: 'SYSTEM', body: `Linked to client ticket ${ticket.key}` }] : []),
      ]) });
      return created;
    });
    const full = await loadReview(review.id, viewerOf(req));
    const log = (action, summary, metadata) => logActivity({ actorId: me(req), organizationId: null, entityType: 'ProductReview', entityId: review.id, action, summary, metadata });
    log('review.created', `Asked for a review ${full.key}: ${title}`, { key: full.key, organizationId: client.id, ownerTeamIds, submitterTeamId, responsibleId, ticketId: ticket?.id || null });
    if (ownerTeams.length) log('review.routed', `Sent to the ${teamLabel} team${ownerTeams.length > 1 ? 's' : ''}: ${full.key} ${title}`, { ownerTeamIds });
    if (responsibleId) log('review.assigned', `${personName(responsibleUser)} assigned as responsible reviewer: ${full.key} ${title}`, { responsibleId });

    const v1 = full.items.filter((i) => i.version === 1);
    const who = req.currentUser.name || req.currentUser.email;
    const label = `${full.key} · ${title}`;
    pingReview({ userIds: reviewerIds, actorId: me(req), review: full, kind: 'request', items: v1, title: `Review requested: ${label}`, body: `${who} asked you to review "${title}" for ${client.name}.` });
    // Assigned: only that person is told. Not assigned: every member of every chosen team is told it is waiting.
    const heard = new Set(reviewerIds);
    const teamStaff = responsibleId || !ownerTeamIds.length ? [] : (await teamStaffIds(ownerTeamIds)).filter((id) => !heard.has(id));
    const aud = assignmentAudience({ responsibleId: responsibleId && !reviewerIds.includes(responsibleId) ? responsibleId : null, teamStaff, requesterId: me(req) });
    if (aud.kind === 'assigned' && aud.userIds.length) pingReview({ userIds: aud.userIds, actorId: me(req), review: full, kind: 'assigned', items: v1, title: `Review assigned to you: ${label}`, body: `${who} made you the responsible reviewer for "${title}" (${client.name}).` });
    if (aud.kind === 'routed' && aud.userIds.length) pingReview({ userIds: aud.userIds, actorId: me(req), review: full, kind: 'routed', items: v1, title: `Review waiting for your team: ${label}`, body: `${who} sent "${title}" (${client.name}) to ${teamLabel}. Someone needs to take it.` });
    res.status(201).json(full);
  } catch (e) { await discardAll(uploaded); throw e; }
});

router.get('/reviews/:id', async (req, res) => {
  await mustLoad(req, req.params.id);
  res.json(await loadReview(req.params.id, viewerOf(req)));
});

// Add more links/files. `newVersion=true` starts a new round: every reviewer's decision resets and they are told.
router.post('/reviews/:id/items', withFiles, async (req, res) => {
  const uploaded = req.files || [];
  try {
    const r = await mustLoad(req, req.params.id, { requester: true });
    if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
    const links = normalizeLinks(req.body.links);
    if (!links.length && !uploaded.length) throw new AppError('Add a link or a file.', 400, 'REVIEW_EMPTY');
    const newVersion = String(req.body.newVersion) === 'true';
    const version = newVersion ? r.version + 1 : r.version;
    const note = cleanText(req.body.note, 1000);
    await prisma.$transaction(async (tx) => {
      await tx.productReviewItem.createMany({ data: await itemRows({ reviewId: r.id, version, addedById: me(req), links, uploaded, fileProducts: parseProducts(req.body.fileProducts) }) });
      if (newVersion) {
        await tx.productReview.update({ where: { id: r.id }, data: { version, status: 'IN_REVIEW', sharedWithClientAt: null } }); // a new version has to be approved (and shared) again
        await tx.productReviewer.updateMany({ where: { reviewId: r.id }, data: { decision: 'PENDING', decidedAt: null, note: null } });
        await tx.productReviewComment.create({ data: { reviewId: r.id, authorId: me(req), kind: 'VERSION', body: note || `Uploaded version ${version}`, version } });
      }
    });
    const full = await loadReview(r.id, viewerOf(req));
    rlog(req, r, newVersion ? 'review.version' : 'review.items_added', newVersion ? `Uploaded version ${version}` : 'Added to the review', { version });
    if (newVersion) pingReview({ userIds: r.reviewers.map((x) => x.userId), actorId: me(req), review: full, kind: 'version', note, items: full.items.filter((i) => i.version === version), title: `New version to review: ${r.title}`, body: `Version ${version} is ready. Your earlier decision was reset.` });
    res.status(201).json(full);
  } catch (e) { await discardAll(uploaded); throw e; }
});

// Rename / re-point / re-label one link or file of this review (the requester or an admin). The change is written to the timeline.
router.patch('/reviews/:id/items/:itemId', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  if (!(r.requesterId === me(req) || isAdmin(req))) throw new AppError('Only the person who asked for this review can edit its files and links.', 403, 'REVIEW_REQUESTER_ONLY');
  if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
  const item = await prisma.productReviewItem.findFirst({ where: { id: req.params.itemId, reviewId: r.id } });
  if (!item) throw new AppError('Item not found', 404);
  const has = (k) => Object.prototype.hasOwnProperty.call(req.body, k);
  const data = {};
  if (has('title')) {
    const title = cleanText(req.body.title, 200);
    if (!title) throw new AppError('Give it a name.', 400);
    if (title !== item.title) data.title = title;
  }
  if (item.kind === 'LINK' && has('url')) {
    const [l] = normalizeLinks([{ url: req.body.url }]);
    if (!l) throw new AppError('Enter a valid link.', 400, 'REVIEW_BAD_LINK');
    if (l.url !== item.url) data.url = l.url;
  }
  if (has('product')) {
    const product = cleanProduct(req.body.product);
    if (product !== (item.productName || null)) data.productName = product;
  }
  if (!Object.keys(data).length) throw new AppError('Nothing changed.', 400, 'REVIEW_ASSIGN_NOOP');
  await prisma.$transaction([
    prisma.productReviewItem.update({ where: { id: item.id }, data }),
    prisma.productReviewComment.createMany({ data: eventRows(r.id, me(req), r.version, [{ kind: 'SYSTEM', body: `Edited ${item.kind === 'LINK' ? 'link' : 'file'} "${(data.title || item.title).slice(0, 80)}"` }]) }),
  ]);
  rlog(req, r, 'review.item_edited', `Edited ${item.kind === 'LINK' ? 'a link' : 'a file'}`, { itemId: item.id, changed: Object.keys(data), previous: { title: item.title, url: item.url, productName: item.productName } });
  res.json(await loadReview(r.id, viewerOf(req)));
});

// Remove one link or file (the requester or an admin). The current version always keeps at least one item.
router.delete('/reviews/:id/items/:itemId', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  if (!(r.requesterId === me(req) || isAdmin(req))) throw new AppError('Only the person who asked for this review can remove its files and links.', 403, 'REVIEW_REQUESTER_ONLY');
  if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
  const item = await prisma.productReviewItem.findFirst({ where: { id: req.params.itemId, reviewId: r.id } });
  if (!item) throw new AppError('Item not found', 404);
  if (item.version === r.version && (await prisma.productReviewItem.count({ where: { reviewId: r.id, version: r.version } })) <= 1) throw new AppError('A review needs at least one link or file. Add another one first.', 409, 'REVIEW_LAST_ITEM');
  await prisma.$transaction([
    prisma.productReviewItem.delete({ where: { id: item.id } }),
    prisma.productReviewComment.createMany({ data: eventRows(r.id, me(req), r.version, [{ kind: 'SYSTEM', body: `Removed ${item.kind === 'LINK' ? 'link' : 'file'} "${item.title.slice(0, 80)}"` }]) }),
  ]);
  if (item.storageKey) await discard(storagePath(item.storageKey, 'reviews'));
  rlog(req, r, 'review.item_removed', `Removed ${item.kind === 'LINK' ? 'a link' : 'a file'}`, { itemId: item.id, title: item.title, url: item.url });
  res.json(await loadReview(r.id, viewerOf(req)));
});

// A reviewer's decision. Changing your mind is allowed until a new version resets everything.
router.post('/reviews/:id/decision', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  const slot = r.reviewers.find((x) => x.userId === me(req));
  if (!slot) throw new AppError('You are not a reviewer on this request.', 403, 'REVIEW_NOT_REVIEWER');
  if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
  const decision = req.body.decision;
  if (!['APPROVED', 'CHANGES_REQUESTED'].includes(decision)) throw new AppError('Choose Approve or Request changes.', 400);
  const note = cleanText(req.body.note, 2000);
  if (decision === 'CHANGES_REQUESTED' && !note) throw new AppError('Tell them what to change.', 400, 'REVIEW_NOTE_REQUIRED');
  await prisma.$transaction([
    prisma.productReviewer.update({ where: { reviewId_userId: { reviewId: r.id, userId: me(req) } }, data: { decision, note: note || null, decidedAt: new Date() } }),
    prisma.productReviewComment.create({ data: { reviewId: r.id, authorId: me(req), kind: decision === 'APPROVED' ? 'APPROVED' : 'CHANGES', body: note || (decision === 'APPROVED' ? 'Approved' : ''), version: r.version } }),
  ]);
  const change = await refreshStatus(r.id);
  const full = await loadReview(r.id, viewerOf(req));
  rlog(req, r, decision === 'APPROVED' ? 'review.approved' : 'review.changes_requested', decision === 'APPROVED' ? 'Approved' : 'Asked for changes', { version: r.version });
  const name = req.currentUser.name || req.currentUser.email;
  const kind = decision === 'APPROVED' ? 'approved' : 'changes';
  pingReview({ userIds: [r.requesterId], actorId: me(req), review: full, kind, note, items: [], title: decision === 'APPROVED' ? `${name} approved: ${r.title}` : `${name} asked for changes: ${r.title}`, body: note || (decision === 'APPROVED' ? 'No comments.' : '') });
  // Everyone approved: tell the requester once with a clear subject.
  if (change && change.before !== 'APPROVED' && change.after === 'APPROVED') pingReview({ userIds: [r.requesterId], actorId: null, review: full, kind: 'approved', items: [], title: `Fully approved: ${r.title}`, body: 'Every reviewer approved this.' });
  res.json(full);
});

router.post('/reviews/:id/comments', withFiles, async (req, res) => {
  const uploaded = req.files || [];
  try {
    const r = await mustLoad(req, req.params.id);
    const body = cleanText(req.body.body, 4000);
    const links = normalizeLinks(req.body.links);
    if (!body && !links.length && !uploaded.length) throw new AppError('Write a comment or attach something first.', 400);
    if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
    // Reply: the parent must be a comment/decision of THIS review (never a system row). Very deep threads attach one level up.
    let parent = null; let parentId = null;
    const wanted = cleanText(req.body.parentId, 60);
    if (wanted) {
      const all = await prisma.productReviewComment.findMany({ where: { reviewId: r.id }, select: { id: true, parentId: true, kind: true, authorId: true } });
      parent = all.find((c) => c.id === wanted);
      if (!parent || !REPLYABLE_KINDS.includes(parent.kind)) throw new AppError('You can only reply to a comment on this review.', 400, 'REVIEW_BAD_PARENT');
      parentId = replyTarget(parent, new Map(all.map((c) => [c.id, c])));
    }
    const attachments = [
      ...links.map((l) => ({ kind: 'LINK', title: l.title, url: l.url })),
      ...uploaded.map((f) => ({ kind: 'FILE', title: path.basename(f.originalname).slice(0, 200), originalName: path.basename(f.originalname).slice(0, 255), storageKey: f.filename, mimeType: f.mimetype, size: f.size })),
    ];
    await prisma.productReviewComment.create({ data: { reviewId: r.id, authorId: me(req), kind: 'COMMENT', body, version: r.version, parentId, ...(attachments.length ? { attachments: { create: attachments } } : {}) } });
    const full = await loadReview(r.id, viewerOf(req));
    rlog(req, r, parent ? 'review.replied' : 'review.commented', parent ? 'Replied on the review' : 'Commented on the review', { version: r.version, parentId, attachments: attachments.length });
    const name = req.currentUser.name || req.currentUser.email;
    const preview = body ? body.slice(0, 200) : `Shared ${attachments.length} attachment${attachments.length > 1 ? 's' : ''}`;
    const others = [r.requesterId, ...r.reviewers.map((x) => x.userId), r.responsibleId].filter((id) => id && id !== parent?.authorId);
    pingReview({ userIds: others, actorId: me(req), review: full, kind: 'comment', title: `${name} ${parent ? 'replied' : 'commented'} on: ${r.title}`, body: preview });
    if (parent) pingReview({ userIds: [parent.authorId], actorId: me(req), review: full, kind: 'comment', title: `${name} replied to your comment on: ${r.title}`, body: preview });
    res.status(201).json(full);
  } catch (e) { await discardAll(uploaded); throw e; }
});

// Open or download a file attached to a conversation message.
router.get('/reviews/:id/comments/:commentId/attachments/:attId/file', async (req, res) => {
  await mustLoad(req, req.params.id);
  const att = await prisma.productReviewCommentAttachment.findFirst({ where: { id: req.params.attId, commentId: req.params.commentId, kind: 'FILE', comment: { reviewId: req.params.id } } });
  if (!att?.storageKey) throw new AppError('File not found', 404);
  const file = storagePath(att.storageKey, 'reviews');
  if (!fs.existsSync(file)) throw new AppError('File not found', 404);
  if (req.query.inline && /^(image\/|application\/pdf)/.test(att.mimeType || '')) { res.type(att.mimeType); return res.sendFile(file); }
  res.download(file, att.originalName || att.title);
});

// Toggle an emoji reaction on a comment, reply or decision (adds it, or removes it if you already reacted). Same emoji set as chat.
router.put('/reviews/:id/comments/:commentId/reaction', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
  const emoji = String(req.body.emoji || '');
  if (!REACTION_EMOJIS.includes(emoji)) throw new AppError('Pick one of the available reactions.', 400, 'REVIEW_BAD_REACTION');
  const c = await prisma.productReviewComment.findFirst({ where: { id: req.params.commentId, reviewId: r.id }, select: { id: true, kind: true } });
  if (!c) throw new AppError('Comment not found', 404);
  if (!REPLYABLE_KINDS.includes(c.kind)) throw new AppError('You cannot react to system entries.', 409, 'REVIEW_COMMENT_NOT_REACTABLE');
  const key = { commentId: c.id, userId: me(req), emoji };
  const had = await prisma.productReviewCommentReaction.findUnique({ where: { commentId_userId_emoji: key } });
  if (had) await prisma.productReviewCommentReaction.delete({ where: { commentId_userId_emoji: key } });
  else { try { await prisma.productReviewCommentReaction.create({ data: key }); } catch (e) { if (e?.code !== 'P2002') throw e; } } // a double tap races to the same row: fine
  const rows = await prisma.productReviewCommentReaction.findMany({ where: { commentId: c.id }, orderBy: { createdAt: 'asc' } });
  res.json({ id: c.id, reactions: groupReactions(rows) });
});

// Edit your own comment or reply. The old text is kept in the activity log; the thread shows "edited".
router.patch('/reviews/:id/comments/:commentId', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  const c = await prisma.productReviewComment.findFirst({ where: { id: req.params.commentId, reviewId: r.id } });
  if (!c) throw new AppError('Comment not found', 404);
  if (c.authorId !== me(req)) throw new AppError('You can only edit your own comments.', 403, 'REVIEW_COMMENT_AUTHOR_ONLY');
  if (!canEditComment(c, me(req), r.status)) throw new AppError(r.status === 'CANCELLED' ? 'This review was withdrawn.' : 'Only comments you wrote can be edited, not decisions or system entries.', 409, 'REVIEW_COMMENT_NOT_EDITABLE');
  const body = cleanText(req.body.body, 4000);
  if (!body) throw new AppError('A comment cannot be empty.', 400);
  if (body === c.body) throw new AppError('Nothing changed.', 400, 'REVIEW_ASSIGN_NOOP');
  await prisma.productReviewComment.update({ where: { id: c.id }, data: { body, editedAt: new Date() } });
  rlog(req, r, 'review.comment_edited', 'Edited a comment', { commentId: c.id, previousBody: c.body, previousEditedAt: c.editedAt });
  res.json(await loadReview(r.id, viewerOf(req)));
});

// Add reviewers later (people or teams).
router.post('/reviews/:id/reviewers', async (req, res) => {
  const r = await mustLoad(req, req.params.id, { requester: true });
  if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
  const teamIds = jsonList(req.body.teamIds);
  const have = new Set(r.reviewers.map((x) => x.userId));
  const added = (await resolveReviewers({ teamIds, userIds: jsonList(req.body.reviewerIds), requesterId: me(req) })).filter((id) => !have.has(id));
  if (!added.length) throw new AppError('Those people are already reviewers (or nobody was chosen).', 400);
  const addedUsers = await prisma.user.findMany({ where: { id: { in: added } }, select: { name: true, email: true } });
  await prisma.$transaction([
    prisma.productReviewer.createMany({ data: added.map((userId) => ({ reviewId: r.id, userId })) }),
    prisma.productReview.update({ where: { id: r.id }, data: { teamIds: [...new Set([...r.teamIds, ...teamIds])] } }),
    prisma.productReviewComment.createMany({ data: eventRows(r.id, me(req), r.version, [{ kind: 'SYSTEM', body: `Added ${added.length > 1 ? `${added.length} reviewers` : 'a reviewer'}: ${addedUsers.map(personName).slice(0, 6).join(', ')}${added.length > 6 ? '…' : ''}` }]) }),
  ]);
  await refreshStatus(r.id);
  rlog(req, r, 'review.reviewers_added', `Added ${added.length} reviewer${added.length > 1 ? 's' : ''}`, { userIds: added });
  const full = await loadReview(r.id, viewerOf(req));
  pingReview({ userIds: added, actorId: me(req), review: full, kind: 'request', items: full.items.filter((i) => i.version === full.version), title: `Review requested: ${r.title}`, body: `${req.currentUser.name || req.currentUser.email} asked you to review "${r.title}".` });
  res.json(full);
});

// Nudge everyone who has not decided yet (at most once every 6 hours).
router.post('/reviews/:id/remind', async (req, res) => {
  const r = await mustLoad(req, req.params.id, { requester: true });
  if (!['IN_REVIEW', 'CHANGES_REQUESTED'].includes(r.status)) throw new AppError('Nothing to remind: this review is finished.', 409);
  if (r.lastRemindedAt && Date.now() - new Date(r.lastRemindedAt).getTime() < 6 * 3600 * 1000) throw new AppError('You already sent a reminder a short while ago. Try again later.', 429, 'REVIEW_REMIND_SOON');
  const pending = r.reviewers.filter((x) => x.decision === 'PENDING').map((x) => x.userId);
  if (!pending.length) throw new AppError('Everyone has already responded.', 400);
  await prisma.productReview.update({ where: { id: r.id }, data: { lastRemindedAt: new Date() } });
  const full = await loadReview(r.id, viewerOf(req));
  pingReview({ userIds: pending, actorId: me(req), review: full, kind: 'nudge', items: full.items.filter((i) => i.version === full.version), title: `Reminder: please review ${r.title}`, body: 'Your review is still pending.' });
  res.json({ reminded: pending.length });
});

router.post('/reviews/:id/withdraw', async (req, res) => {
  const r = await mustLoad(req, req.params.id, { requester: true });
  if (r.status === 'CANCELLED') return res.json(await loadReview(r.id, viewerOf(req)));
  await prisma.$transaction([
    prisma.productReview.update({ where: { id: r.id }, data: { status: 'CANCELLED' } }),
    prisma.productReviewComment.create({ data: { reviewId: r.id, authorId: me(req), kind: 'SYSTEM', body: 'Withdrew this review', version: r.version } }),
  ]);
  rlog(req, r, 'review.withdrawn', 'Withdrew the review');
  res.json(await loadReview(r.id, viewerOf(req)));
});

// Reopen a withdrawn review (back to in-review with the current decisions recalculated).
router.post('/reviews/:id/reopen', async (req, res) => {
  const r = await mustLoad(req, req.params.id, { requester: true });
  if (r.status !== 'CANCELLED') throw new AppError('This review is not withdrawn.', 409);
  await prisma.productReview.update({ where: { id: r.id }, data: { status: computeStatus(r.reviewers.map((x) => x.decision), 'IN_REVIEW') } });
  await prisma.productReviewComment.create({ data: { reviewId: r.id, authorId: me(req), kind: 'SYSTEM', body: 'Reopened this review', version: r.version } });
  rlog(req, r, 'review.reopened', 'Reopened the review');
  res.json(await loadReview(r.id, viewerOf(req)));
});

// Route to one or more teams and/or name the responsible reviewer. Nothing is deleted: every change adds a timeline row and an activity entry.
// Who: the requester, admins and people in an owning team. A team member picks (or takes) the reviewer from the teams without every member becoming a reviewer.
router.post('/reviews/:id/assign', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
  const who = { userId: me(req), isAdmin: isAdmin(req), myTeamIds: myTeams(req) };
  if (!canAssignReview(r, who)) throw new AppError('Only the requester, an admin or someone in an owning team can assign this review.', 403, 'REVIEW_ASSIGN_FORBIDDEN');

  const has = (k) => Object.prototype.hasOwnProperty.call(req.body, k);
  const hasTeams = has('ownerTeamIds') || has('ownerTeamId');
  const hasResp = has('responsibleId');
  const prevTeamIds = ownerTeamIdsOf(r);
  const nextTeamIds = hasTeams ? cleanTeamIds(has('ownerTeamIds') ? req.body.ownerTeamIds : req.body.ownerTeamId) : prevTeamIds;
  const sameTeams = nextTeamIds.length === prevTeamIds.length && nextTeamIds.every((t) => prevTeamIds.includes(t));
  const removed = prevTeamIds.filter((t) => !nextTeamIds.includes(t));
  const added = nextTeamIds.filter((t) => !prevTeamIds.includes(t));
  if (!sameTeams && !nextTeamIds.length && !canClearTeam(r, who)) throw new AppError('Only the requester or an admin can take every team off a review. Send it to another team instead.', 403, 'REVIEW_TEAM_CLEAR_FORBIDDEN');
  const nextTeams = await activeInternalTeams(nextTeamIds);
  // The responsible reviewer stays only while they are still in one of the teams (when teams changed); otherwise nobody is responsible unless one is named now.
  let keepResp = r.responsibleId;
  if (!sameTeams && keepResp && nextTeamIds.length) {
    const still = await prisma.user.findFirst({ where: { id: keepResp, memberships: { some: { isActive: true, teamMemberships: { some: { teamId: { in: nextTeamIds } } } } } }, select: { id: true } });
    if (!still) keepResp = null;
  }
  const nextRespId = hasResp ? cleanText(req.body.responsibleId, 60) || null : keepResp;
  if (sameTeams && nextRespId === r.responsibleId) throw new AppError('Nothing to change.', 400, 'REVIEW_ASSIGN_NOOP');
  const nextResp = nextRespId ? await assertResponsible({ userId: nextRespId, ownerTeamIds: nextTeamIds, requesterId: r.requesterId }) : null;

  const oldSlot = r.responsibleId ? r.reviewers.find((x) => x.userId === r.responsibleId) : null;
  const respChanged = nextRespId !== r.responsibleId;
  // The previous responsible reviewer's slot goes only if they never decided and were not picked as an individual reviewer. A recorded decision stays.
  const dropOld = respChanged && oldSlot && oldSlot.assigned && oldSlot.decision === 'PENDING';
  const keepsSlot = (id) => r.reviewers.some((x) => x.userId === id && !(dropOld && x.userId === r.responsibleId));
  const remaining = r.reviewers.filter((x) => !(dropOld && x.userId === r.responsibleId)).length + (nextRespId && !keepsSlot(nextRespId) ? 1 : 0);
  if (!remaining && !nextTeamIds.length) throw new AppError('A review needs a team or at least one reviewer.', 400, 'REVIEW_NO_REVIEWERS');

  const oldResp = r.responsibleId ? await prisma.user.findUnique({ where: { id: r.responsibleId }, select: { id: true, name: true, email: true } }) : null;
  const names = await teamNames([...prevTeamIds, ...nextTeamIds]);
  const list = (ids) => ids.map((t) => names[t]?.name).filter(Boolean).join(', ');
  const events = [];
  if (!sameTeams) events.push({ kind: 'ROUTED', body: nextTeamIds.length ? (prevTeamIds.length ? `Teams changed: now ${list(nextTeamIds)}${removed.length ? ` (removed ${list(removed)})` : ''}` : `Sent to ${list(nextTeamIds)}`) : `Taken off ${list(prevTeamIds)}` });
  if (respChanged) events.push({ kind: oldResp ? 'REASSIGNED' : 'ASSIGNED', body: nextResp ? (oldResp ? `Reassigned from ${personName(oldResp)} to ${personName(nextResp)}` : `${personName(nextResp)} is responsible for reviewing`) : `${personName(oldResp)} is no longer responsible` });

  await prisma.$transaction(async (tx) => {
    if (dropOld) await tx.productReviewer.delete({ where: { reviewId_userId: { reviewId: r.id, userId: r.responsibleId } } });
    if (nextRespId && !r.reviewers.some((x) => x.userId === nextRespId)) await tx.productReviewer.create({ data: { reviewId: r.id, userId: nextRespId, assigned: true } });
    await tx.productReview.update({ where: { id: r.id }, data: { ownerTeamId: nextTeamIds[0] || null, ownerTeamIds: nextTeamIds, responsibleId: nextRespId } });
    await tx.productReviewComment.createMany({ data: eventRows(r.id, me(req), r.version, events) });
  });
  await refreshStatus(r.id);
  const full = await loadReview(r.id, viewerOf(req));
  if (!sameTeams) rlog(req, r, 'review.routed', nextTeamIds.length ? `Sent to ${list(nextTeamIds)}` : 'Taken off its teams', { from: prevTeamIds, to: nextTeamIds });
  if (respChanged) rlog(req, r, oldResp ? 'review.reassigned' : 'review.assigned', nextResp ? `${personName(nextResp)} is now responsible` : 'Responsible reviewer removed', { from: r.responsibleId, to: nextRespId });

  const actor = req.currentUser.name || req.currentUser.email;
  const items = full.items.filter((i) => i.version === full.version);
  const label = `${full.key || ''} ${r.title}`.trim();
  const clientName = full.client?.name ? ` (${full.client.name})` : '';
  // Assigned: only that person is told. Nobody named: every member of the newly added teams (or all teams if nobody was responsible before) is told.
  const audTeams = !nextRespId ? (added.length ? added : (respChanged ? nextTeamIds : [])) : [];
  const aud = assignmentAudience({ responsibleId: nextRespId, teamStaff: audTeams.length ? await teamStaffIds(audTeams) : [], requesterId: me(req) });
  if (aud.kind === 'assigned' && nextResp && respChanged) pingReview({ userIds: aud.userIds, actorId: me(req), review: full, kind: 'assigned', items, title: `Review assigned to you: ${label}`, body: `${actor} made you the responsible reviewer for "${r.title}"${clientName}.` });
  if (aud.kind === 'routed' && aud.userIds.length) pingReview({ userIds: aud.userIds, actorId: me(req), review: full, kind: 'routed', items, title: `Review waiting for your team: ${label}`, body: `${actor} sent "${r.title}"${clientName} to ${list(audTeams)}. Someone needs to take it.` });
  if (respChanged && oldResp) pingReview({ userIds: [oldResp.id], actorId: me(req), review: full, kind: 'comment', title: `You are no longer responsible for: ${label}`, body: nextResp ? `${actor} reassigned it to ${personName(nextResp)}.` : `${actor} removed the responsible reviewer.` });
  pingReview({ userIds: [r.requesterId], actorId: me(req), review: full, kind: 'comment', title: `Review ${nextResp ? 'assigned' : 'routed'}: ${label}`, body: events.map((e) => e.body).join('. ') });
  res.json(full);
});

// Link (or unlink) the one client ticket this review is shared through. The ticket's own access rules decide who can pick it.
router.post('/reviews/:id/ticket', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  if (!(isAdmin(req) || r.requesterId === me(req))) throw new AppError('Only the requester or an admin can link a client ticket.', 403, 'REVIEW_REQUESTER_ONLY');
  if (r.status === 'CANCELLED') throw new AppError('This review was withdrawn.', 409);
  const ticketId = cleanText(req.body.ticketId, 60) || null;
  if (ticketId === r.ticketId) throw new AppError('Nothing to change.', 400, 'REVIEW_ASSIGN_NOOP');
  const ticket = ticketId ? await assertClientTicket(req, ticketId, r.organizationId) : null;
  await prisma.$transaction([
    prisma.productReview.update({ where: { id: r.id }, data: { ticketId: ticket?.id || null, sharedWithClientAt: null } }),
    prisma.productReviewComment.createMany({ data: eventRows(r.id, me(req), r.version, [{ kind: 'SYSTEM', body: ticket ? `Linked to client ticket ${ticket.key}` : 'Unlinked the client ticket' }]) }),
  ]);
  rlog(req, r, ticket ? 'review.ticket_linked' : 'review.ticket_unlinked', ticket ? `Linked to client ticket ${ticket.key}` : 'Unlinked the client ticket', { ticketId });
  res.json(await loadReview(r.id, viewerOf(req)));
});

// Share an approved review with the client by posting a CLIENT-visible comment on the linked ticket, through the ticket's own comment rules.
// The review's own conversation, notes and files stay internal: only the text sent here reaches the client.
router.post('/reviews/:id/share-client', async (req, res) => {
  const r = await mustLoad(req, req.params.id);
  if (!(isAdmin(req) || r.requesterId === me(req) || r.responsibleId === me(req))) throw new AppError('Only the requester, the responsible reviewer or an admin can share this with the client.', 403, 'REVIEW_SHARE_FORBIDDEN');
  const ticket = await linkedTicket(r.ticketId);
  const check = canShareWithClient({ status: r.status, ticket });
  if (!check.ok) throw new AppError(check.reason, 409, 'REVIEW_NOT_SHAREABLE');
  const items = await prisma.productReviewItem.findMany({ where: { reviewId: r.id, version: r.version }, orderBy: { createdAt: 'asc' } });
  const note = cleanText(req.body.body, 4000) || clientShareBody({ title: r.title, version: r.version, products: distinctProducts(items), links: items.filter((i) => i.kind === 'LINK') });
  await addTicketComment(ctxOf(req), ticket.id, { body: note, visibility: 'CLIENT' }); // same access + notification path as any ticket comment; throws if this person cannot open the ticket
  await prisma.$transaction([
    prisma.productReview.update({ where: { id: r.id }, data: { sharedWithClientAt: new Date() } }),
    prisma.productReviewComment.createMany({ data: eventRows(r.id, me(req), r.version, [{ kind: 'CLIENT_SHARED', body: `Shared with the client on ${ticket.key} (${ticket.organization?.name || 'client'})` }]) }),
  ]);
  rlog(req, r, 'review.shared_with_client', `Shared with the client on ${ticket.key}`, { ticketId: ticket.id, version: r.version });
  res.json(await loadReview(r.id, viewerOf(req)));
});

// Open or download a file. ?inline=1 shows images/PDFs in the browser instead of downloading.
router.get('/reviews/:id/items/:itemId/file', async (req, res) => {
  await mustLoad(req, req.params.id);
  const item = await prisma.productReviewItem.findFirst({ where: { id: req.params.itemId, reviewId: req.params.id, kind: 'FILE' } });
  if (!item?.storageKey) throw new AppError('File not found', 404);
  const file = storagePath(item.storageKey, 'reviews');
  if (!fs.existsSync(file)) throw new AppError('File not found', 404);
  if (req.query.inline && /^(image\/|application\/pdf)/.test(item.mimeType || '')) { res.type(item.mimeType); return res.sendFile(file); }
  res.download(file, item.originalName || item.title);
});

export default router;
