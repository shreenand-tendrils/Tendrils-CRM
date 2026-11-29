// Ticket domain logic: client vs staff routing rules, team-first assignee planning,
// lifecycle/status transitions, history events, comments and notifications.
// `ctx` is the request's auth context ({ currentUser, memberships, isInternal, can, ... })
// — never req/res, which stay in routes.
import crypto from 'node:crypto';
import { prisma } from '../db.js';
import { ticketScope, canSeeOrg } from '../rbac/scope.js';
import { storagePath, discard } from './storage.js';
import { canViewTicket, ticketEditScope, TICKET_FIELDS, clientStatusChangeAllowed } from '../rbac/policies.js';
import { logActivity } from './activity.js';
import { notifyAssignment, notifyCollaborators } from './assignment.service.js';
import { attachToComment, withFiles } from './commentFiles.js';
import { reactionInclude, shapeComment, canEditThreadComment, replyVisibility, resolveParent, toggleCommentReaction, newMentions } from './commentThreads.js';
import { notifyPeople, notifyTeams, findTriagers, findTeamManagers } from './notify.service.js';
import { assertDueNotPast, assertAssignable, assertAssignees, assertProjectInOrg, assertInternalTeam, loadTeamMemberIds } from './guards.js';
import { syncTaskFromTicket, syncCollaboratorsToTask, assertTicketWorkComplete } from './ticketTask.service.js';
import { recordTicketEvents, loadNames } from './ticketHistory.service.js';
import { diffTicketEvents, clientView } from './ticketEvents.js';
import { accessTeamIdsFor, isMemberOfAnyTeam, planAssignee, planCollaborators, normalizeTeamPicks } from './ticketRouting.js';
import { canDeleteTicket, reviewTaskAsClient } from './review.js';
import { AppError } from '../errors/AppError.js';
import * as game from './gamification.service.js';
import { loadContextByUserId, MODES } from './session.js';

const authorSelect = { author: { select: { id: true, name: true, email: true } } };
const ticketUrl = (t) => `/?ticket=${t.id}`;
const nice = (v) => String(v).replaceAll('_', ' ').toLowerCase();

/** Keep the right people in the loop. Clients only ever hear about CLIENT-visible events. */
/** Which of these users are employees (active member of the internal workspace)? Used for team-to-team tickets. */
async function employeeIdSet(ids) {
  const u = [...new Set((ids || []).filter(Boolean))];
  if (!u.length) return new Set();
  const rows = await prisma.membership.findMany({ where: { userId: { in: u }, isActive: true, organization: { type: 'INTERNAL' } }, select: { userId: true } });
  return new Set(rows.map((r) => r.userId));
}

/** Everyone on the team side who must hear about a ticket: the assignee, whoever holds its tasks, the previous assignee, and - when nobody
 *  is assigned (e.g. after a send-back) - every member of the ticket's team(s) plus admins. Not just admins. */
async function ticketStaffIds(t, extra = []) {
  const [tasks, route] = await Promise.all([
    prisma.task.findMany({ where: { ticketId: t.id, autoCreated: false }, select: { assigneeId: true, assignees: { select: { userId: true } } } }),
    prisma.ticket.findUnique({ where: { id: t.id }, select: { assigneeId: true, teamId: true, teamAccesses: { select: { teamId: true } }, collaborators: { select: { userId: true } } } }),
  ]);
  const ids = new Set([t.assigneeId, route?.assigneeId, ...(route?.collaborators || []).map((c) => c.userId), ...extra, ...tasks.flatMap((k) => [k.assigneeId, ...k.assignees.map((a) => a.userId)])].filter(Boolean));
  if (!route?.assigneeId) {
    const teamIds = [route?.teamId, ...(route?.teamAccesses || []).map((a) => a.teamId)].filter(Boolean);
    for (const u of teamIds.length ? await findTeamManagers(teamIds) : []) ids.add(u.id);
    for (const u of await findTriagers()) ids.add(u.id);
  }
  return [...ids];
}

async function notifyTicket(ctx, t, { title, body, toRequester = false, requesterIsEmployee = false, extra = [] }) {
  const requesterIsClient = t.requesterId && (t.visibility === 'CLIENT' || requesterIsEmployee);
  const staff = toRequester ? [] : await ticketStaffIds(t, extra);
  const ids = toRequester ? (requesterIsClient ? [t.requesterId] : []) : staff;
  await notifyPeople({ userIds: ids, actorId: ctx.currentUser.id, type: 'STATUS_CHANGE', title, body, href: ticketUrl(t) });
}

/** Teams on the ticket that nobody is already engaged from. When the requester, assignee and commenters are one person (or all on
 *  one team), the other participating teams would never hear anything - so their members get the mail instead. */
async function uncoveredTeamPeople(t, engagedIds, actorId) {
  const teamIds = [...new Set([t.teamId, ...(t.teamAccesses || []).map((a) => a.teamId)].filter(Boolean))];
  if (!teamIds.length) return [];
  const engaged = [...new Set([...engagedIds, actorId].filter(Boolean))];
  const covered = new Set((await prisma.teamMember.findMany({
    where: { teamId: { in: teamIds }, membership: { isActive: true, userId: { in: engaged } } }, select: { teamId: true },
  })).map((r) => r.teamId));
  const open = teamIds.filter((id) => !covered.has(id));
  return open.length ? (await findTeamManagers(open)).map((u) => u.id) : [];
}

export async function loadVisibleTicket(ctx, id) {
  const t = await prisma.ticket.findUnique({ where: { id }, include: { teamAccesses: { select: { teamId: true, accessRole: true, addedById: true } }, collaborators: { select: { userId: true } } } });
  if (!t || !canViewTicket(ctx, t)) throw new AppError('Ticket not found', 404); // hide existence
  return t;
}

const ticketLog = (ctx, t, action, summary) =>
  logActivity({
    actorId: ctx.currentUser.id, organizationId: t.organizationId, entityType: 'ticket', entityId: t.id, action, summary,
    metadata: { visibility: t.visibility, requesterId: t.requesterId },
  });

/** Tell newly added collaborators (in-app + a drafted email with the ticket details and who else is on it). */
async function mailCollaborators(ctx, t, addedIds, accessTeamIds) {
  try {
    const all = (await prisma.ticketCollaborator.findMany({ where: { ticketId: t.id }, select: { userId: true } })).map((c) => c.userId);
    const names = await loadNames({ userIds: [t.assigneeId, ...all], teamIds: accessTeamIds });
    const teamNames = accessTeamIds.map((id) => names.teams[id]).filter(Boolean);
    await notifyCollaborators({
      userIds: addedIds, actor: ctx.currentUser, ticket: t, href: ticketUrl(t), teamNames,
      assigneeName: t.assigneeId ? names.users[t.assigneeId] : null,
      collaboratorNames: all.map((id) => names.users[id]).filter(Boolean),
    });
  } catch (e) { console.error(`[collaborators] could not notify for ${t.key}:`, e.message); } // mail must never break the save
}

export async function listTickets(ctx, query) {
  const q = query.q ? String(query.q) : '';
  const search = q ? { OR: [{ title: { contains: q, mode: 'insensitive' } }, { key: { contains: q, mode: 'insensitive' } }] } : {};
  const byId = query.id ? { id: String(query.id) } : {}; // single-ticket fetch for deep links (the list below is capped at 150)
  const rows = (
    await prisma.ticket.findMany({
      where: { AND: [ticketScope(ctx), search, byId] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 150, // newest raised first (not by last update)
      include: {
        organization: { select: { id: true, name: true, type: true } },
        project: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true } },
        requester: { select: { id: true, name: true, email: true } },
        _count: { select: { comments: true, tasks: true, attachments: { where: { inline: false } } } },
        // Team names are safe client-facing routing metadata: clients need to see which team owns each request.
        teamAccesses: { include: { team: { select: { id: true, name: true, slug: true } } } },
        // collaborators are internal staff detail: clients never see them
        ...(ctx.isInternal ? { collaborators: { select: { userId: true, user: { select: { id: true, name: true, email: true } } }, orderBy: { createdAt: 'asc' } } } : {}),
        // the linked work item is internal: clients never see it
        ...(ctx.isInternal ? { tasks: { select: { id: true, status: true, autoCreated: true, assigneeId: true, assignees: { select: { userId: true } } } } } : {}),
      },
    })
  );
  // How many top-level tasks of each ticket wait for review (clients see these as "ready for your review").
  const waiting = rows.length ? await prisma.task.groupBy({ by: ['ticketId'], where: { ticketId: { in: rows.map((r) => r.id) }, status: 'REVIEW', autoCreated: false, parentId: null }, _count: { _all: true } }) : [];
  const byTicket = Object.fromEntries(waiting.map((w) => [w.ticketId, w._count._all]));
  const emp = ctx.isInternal ? await employeeIdSet(rows.map((r) => r.requesterId)) : new Set();
  return rows.map((r) => ({ ...r, tasksInReview: byTicket[r.id] || 0, requesterIsEmployee: emp.has(r.requesterId) }));
}

/** Sequential, permanent keys per organisation prefix (TEN-0001, TEN-0002, ...). The counter row is locked by the upsert,
 *  so concurrent creates get distinct numbers; a rolled-back create rolls the number back too (no gaps). Old keys are untouched. */
async function createWithUniqueKey(data, slug, client = prisma) {
  const prefix = slug.slice(0, 3).toUpperCase();
  for (let i = 0; i < 5; i++) {
    const [{ lastNumber }] = await client.$queryRaw`INSERT INTO "TicketCounter" ("prefix", "lastNumber") VALUES (${prefix}, 1) ON CONFLICT ("prefix") DO UPDATE SET "lastNumber" = "TicketCounter"."lastNumber" + 1 RETURNING "lastNumber"`;
    const key = `${prefix}-${String(lastNumber).padStart(4, '0')}`;
    if (await client.ticket.findUnique({ where: { key }, select: { id: true } })) continue; // already used by an older ticket: take the next number
    return client.ticket.create({ data: { ...data, key } });
  }
  throw new AppError('Could not allocate a ticket key, please retry', 503);
}

export async function createTicket(ctx, input) {
  let { teamIds = [], collaboratorIds = [], ...data } = input;
  if (!canSeeOrg(ctx, data.organizationId)) throw new AppError('Organization access denied', 403);
  if (!ctx.isInternal && data.visibility === 'INTERNAL') throw new AppError('Only staff can create internal-only tickets', 403);
  // Clients choose the initial owning team; that team's employees pick up the OPEN, unassigned ticket.
  const clientPicks = !ctx.isInternal ? normalizeTeamPicks(data.teamId, teamIds) : null;
  if (clientPicks) {
    const ids = [clientPicks.teamId, ...clientPicks.teamIds].filter(Boolean);
    if (!clientPicks.teamId) throw new AppError('Choose a team so the request enters the correct team queue.', 400, 'TEAM_REQUIRED');
    if (ids.length) {
      const ok = await prisma.team.count({ where: { id: { in: ids }, isActive: true, clientVisible: true, organization: { type: 'INTERNAL' } } });
      if (ok !== ids.length) throw new AppError('Pick one of the teams offered in the list.', 400, 'INVALID_TEAM');
    }
    data = { ...data, teamId: clientPicks.teamId || undefined };
    teamIds = clientPicks.teamIds;
  }
  const crossTeam = ctx.can('ticket.triage') || ctx.can('ticket.route') || ctx.can('work.cross_team');
  if (!crossTeam && data.assigneeId && data.assigneeId !== ctx.currentUser.id) {
    throw new AppError("You don't have permission to assign tickets to others (ticket.triage).", 403);
  }
  if (collaboratorIds.length) {
    // Clients may add collaborators too, but only people from the (client-visible) teams they picked: planCollaborators checks that below.
    if (!ctx.isInternal && collaboratorIds.length > 10) throw new AppError('You can add up to 10 collaborators.', 400, 'TOO_MANY_COLLABORATORS');
    if (ctx.isInternal && !crossTeam) throw new AppError("You don't have permission to add collaborators (ticket.triage).", 403);
  }
  const ownTeamIds = [...new Set(ctx.memberships.flatMap((m) => (m.teamMemberships || []).map((tm) => tm.teamId)))];
  if (ctx.isInternal && !ctx.can('ticket.triage')) {
    if (!crossTeam && data.teamId && !ownTeamIds.includes(data.teamId)) throw new AppError('You can only raise a ticket for one of your own teams.', 403, 'TEAM_SCOPE_DENIED');
    if (!data.teamId && ownTeamIds.length === 1) data.teamId = ownTeamIds[0];
    if (!data.teamId && ownTeamIds.length > 1) throw new AppError('Select which of your teams owns this ticket.', 400, 'TEAM_REQUIRED');
    if (!data.teamId && !ownTeamIds.length) throw new AppError('Join a team before creating an internal ticket.', 400, 'TEAM_REQUIRED');
  }
  await assertProjectInOrg(data.projectId, data.organizationId);
  await assertAssignable(data.assigneeId);
  await assertInternalTeam(data.teamId);
  if (teamIds.length && !crossTeam && ctx.isInternal) throw new AppError('Only authorized triagers can share a ticket with additional teams.', 403); // a client's extra teams were already checked against the client-visible list
  const accessTeamIds = accessTeamIdsFor(data.teamId, teamIds);
  if (ctx.isInternal && data.assigneeId) {
    // Team first, then assignee: the assignee must belong to the ticket's team.
    if (!accessTeamIds.length) throw new AppError('Pick a team first, then choose an assignee from that team.', 409, 'TICKET_NOT_ROUTED');
    const members = await loadTeamMemberIds(accessTeamIds);
    if (!isMemberOfAnyTeam(data.assigneeId, accessTeamIds, members)) throw new AppError('The assignee must be a member of the ticket’s team.', 400, 'ASSIGNEE_NOT_IN_TEAM');
  }
  if (accessTeamIds.length) {
    const valid = await prisma.team.findMany({ where: { id: { in: accessTeamIds }, isActive: true, organization: { type: 'INTERNAL' } }, select: { id: true } });
    if (valid.length !== accessTeamIds.length) throw new AppError('One or more participating teams are invalid.', 400, 'INVALID_TEAM');
  }
  // Collaborators: people from any of the ticket's teams (several teams at once), next to the single assignee.
  let collabIds = [];
  if (collaboratorIds.length) {
    await assertAssignees(collaboratorIds);
    const plan = planCollaborators({ current: [], requested: collaboratorIds, accessIds: accessTeamIds, membersByTeam: await loadTeamMemberIds(accessTeamIds), assigneeId: data.assigneeId || null });
    if (plan.error) throw new AppError(plan.error.message, plan.error.status, plan.error.code);
    collabIds = plan.ids;
  }
  const org = await prisma.organization.findUnique({ where: { id: data.organizationId } });
  const t = await prisma.$transaction(async (tx) => {
    const created = await createWithUniqueKey({ ...data, requesterId: ctx.currentUser.id }, org.slug, tx);
    const ids = [...new Set([...(data.teamId ? [data.teamId] : []), ...teamIds])];
    if (ids.length) await tx.ticketTeamAccess.createMany({ data: ids.map((teamId) => ({ ticketId: created.id, teamId, accessRole: teamId === data.teamId ? 'OWNER' : 'PARTICIPANT', addedById: ctx.currentUser.id })), skipDuplicates: true });
    if (collabIds.length) await tx.ticketCollaborator.createMany({ data: collabIds.map((userId) => ({ ticketId: created.id, userId, addedById: ctx.currentUser.id })), skipDuplicates: true });
    return created;
  });
  await ticketLog(ctx, t, 'created', `Created ticket ${t.key}: ${t.title}`);
  {
    const base = { title: t.title, description: t.description, status: t.status, priority: t.priority, dueDate: t.dueDate, visibility: t.visibility, projectId: t.projectId, teamId: null, assigneeId: null };
    const names = await loadNames({ userIds: [t.assigneeId, ...collabIds], teamIds: accessTeamIds });
    await recordTicketEvents(prisma, t.id, ctx.currentUser.id, [
      { type: 'CREATED', note: t.key, clientVisible: true },
      ...diffTicketEvents({ old: base, updated: t, oldTeamIds: [], newTeamIds: accessTeamIds, newCollaboratorIds: collabIds, names }).filter((e) => ['TEAM', 'ASSIGNEE', 'TEAM_ACCESS', 'COLLABORATOR'].includes(e.type)),
    ]);
  }
  // Every team picked for the ticket (your own team and other teams alike) is emailed; the assignee gets their own assignment mail.
  if (ctx.isInternal && accessTeamIds.length) {
    const destinationTeam = await findTeamManagers(accessTeamIds);
    await notifyPeople({ userIds: destinationTeam.map((u) => u.id).filter((id) => id !== t.assigneeId && !collabIds.includes(id)), actorId: ctx.currentUser.id, type: 'ASSIGNMENT', title: `${t.key} was sent to your team`, body: `${ctx.currentUser.name || ctx.currentUser.email} sent a ticket to your team: "${t.title}" (${t.key}, priority ${String(t.priority || 'MEDIUM').toLowerCase()}).\nAnyone on the team can pick it up - open it and assign it to yourself to start.`, href: ticketUrl(t) });
  }
  // A client request stays OPEN and unassigned until an employee of its chosen team picks it up.
  if (!ctx.isInternal) {
    const audience = accessTeamIds.length ? await findTeamManagers(accessTeamIds) : [];
    await notifyPeople({ userIds: audience.map((u) => u.id), actorId: ctx.currentUser.id, type: 'ASSIGNMENT', title: `New client ticket ${t.key} (${org.name})`, body: `${ctx.currentUser.name || ctx.currentUser.email} from ${org.name} raised a new ticket: "${t.title}" (${t.key}, priority ${String(t.priority || 'MEDIUM').toLowerCase()}).\nIt is waiting for someone on your team to pick it up.`, href: ticketUrl(t) });
  }

  // Assigned ticket => work item for the assignee, automatically.
  let task = null;
  if (t.assigneeId) {
    try {
      task = await prisma.$transaction((tx) => syncTaskFromTicket(tx, t, { changed: ['ALL'], actor: ctx.currentUser }));
    } catch (e) {
      console.error(`[ticket→task] could not create task for ${t.key}:`, e.message); // `npm run backfill:tasks` repairs this
    }
    await notifyAssignment({ userId: t.assigneeId, actor: ctx.currentUser, title: `${t.key} — ${t.title}`, kind: 'ticket', href: ticketUrl(t) });
  }
  if (collabIds.length) {
    if (task) { try { await syncCollaboratorsToTask(prisma, t.id); } catch (e) { console.error(`[ticket→task] could not add collaborators to the task of ${t.key}:`, e.message); } }
    await mailCollaborators(ctx, t, collabIds, accessTeamIds);
  }
  if (ctx.isInternal) game.onCreated('ticket', ctx.currentUser.id, t);
  return { ...t, task: task && { id: task.id, status: task.status } };
}

export async function patchTicket(ctx, id, input) {
  const old = await loadVisibleTicket(ctx, id);
  const { teamIds, collaboratorIds, ...data } = input;
  const scope = ticketEditScope(ctx, old);
  const forbidden = Object.keys(data).filter((k) => !TICKET_FIELDS[scope].includes(k));
  if (scope === 'none' || forbidden.length) {
    throw new AppError(scope === 'none' ? "You can't edit this ticket." : `Your role can't change: ${forbidden.join(', ')}.`, 403);
  }
  // Client tickets: employees submit for client review. Team-to-team tickets (raised by an employee): the person who raised it
  // reviews and approves (or sends back), exactly like a client would. Admins/triagers can always close.
  const reqEmp = (await employeeIdSet([old.requesterId])).has(old.requesterId);
  const isRequester = old.requesterId === ctx.currentUser.id;
  if (ctx.isInternal && !ctx.can('ticket.triage') && data.status === 'CLOSED' && data.status !== old.status && !(reqEmp && isRequester)) {
    throw new AppError(reqEmp ? 'Submit it for review (Review/Test). The person who raised this ticket approves and closes it.' : 'Employees cannot mark a ticket as done. Submit it for client review instead.', 403, 'CLIENT_REVIEW_REQUIRED');
  }
  // Title and description: only the person who raised the ticket may edit them (everyone else uses comments).
  const descChanged = data.description !== undefined && (data.description ?? '') !== (old.description ?? '');
  const titleChanged = data.title !== undefined && data.title !== old.title;
  if ((descChanged || titleChanged) && old.requesterId !== ctx.currentUser.id && !ctx.can('ticket.triage')) throw new AppError('Only the person who raised this ticket or an admin can edit its title or description.', 403, 'TICKET_TEXT_CREATOR_ONLY');
  if (descChanged) data.descriptionEditedAt = new Date();
  if (data.description !== undefined && !descChanged) delete data.description;
  if (data.title !== undefined && !titleChanged) delete data.title;
  if (['REVIEW_TEST', 'CLOSED'].includes(data.status) && data.status !== old.status) await assertTicketWorkComplete(prisma, old.id);
  if (scope === 'client' && data.status !== undefined && !clientStatusChangeAllowed(old.status, data.status)) {
    throw new AppError('You can only approve or send back a ticket that is waiting for your review.', 403, 'CLIENT_STATUS_LOCKED');
  }
  // Due date: only the person who raised the ticket may move it (admins, triagers and assignees cannot).
  const dayOf = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
  const dueChanged = data.dueDate !== undefined && dayOf(data.dueDate) !== dayOf(old.dueDate);
  if (dueChanged && old.requesterId !== ctx.currentUser.id) throw new AppError('Only the person who raised this ticket can change its due date.', 403, 'TICKET_DUE_CREATOR_ONLY');
  if (data.dueDate !== undefined && !dueChanged) delete data.dueDate;
  assertDueNotPast(data.dueDate, old.dueDate);
  await assertProjectInOrg(data.projectId, old.organizationId);
  await assertAssignable(data.assigneeId);
  await assertInternalTeam(data.teamId);
  const nextOwnerTeamId = data.teamId !== undefined ? data.teamId : old.teamId;
  const existingParticipants = (old.teamAccesses || []).filter((a) => a.teamId !== old.teamId).map((a) => a.teamId);
  const nextAccessIds = accessTeamIdsFor(nextOwnerTeamId, teamIds !== undefined ? teamIds : existingParticipants);
  if (teamIds && !ctx.can('ticket.triage') && !ctx.can('ticket.route')) throw new AppError('Only team members routing this ticket or an admin can change participating teams.', 403);
  if (collaboratorIds !== undefined && scope !== 'full') throw new AppError('Only team members routing this ticket or an admin can change its collaborators.', 403);
  if (nextAccessIds.length) {
    const valid = await prisma.team.findMany({ where: { id: { in: nextAccessIds }, organization: { type: 'INTERNAL' } }, select: { id: true } });
    if (valid.length !== nextAccessIds.length) throw new AppError('One or more participating teams are invalid.', 400, 'INVALID_TEAM');
  }
  // Team first, then assignee. Changing the team clears an assignee who is not in the new team.
  const routingTouched = data.teamId !== undefined || teamIds !== undefined;
  let autoUnassigned = false;
  if (ctx.isInternal && (data.assigneeId !== undefined || routingTouched)) {
    const plan = planAssignee({ old, data, accessIds: nextAccessIds, membersByTeam: await loadTeamMemberIds(nextAccessIds), routingTouched });
    if (plan.error) throw new AppError(plan.error.message, plan.error.status, plan.error.code);
    if (plan.assigneeId !== undefined) data.assigneeId = plan.assigneeId;
    autoUnassigned = plan.autoUnassigned;
  }
  // Collaborators: several people from any of the ticket's teams. Re-checked whenever teams, assignee or the list itself change.
  const currentCollabIds = (old.collaborators || []).map((c) => c.userId);
  let collabPlan = null;
  if (ctx.isInternal && (collaboratorIds !== undefined || routingTouched || data.assigneeId !== undefined) && (currentCollabIds.length || collaboratorIds?.length)) {
    if (collaboratorIds?.length) await assertAssignees(collaboratorIds);
    collabPlan = planCollaborators({
      current: currentCollabIds, requested: collaboratorIds, accessIds: nextAccessIds, routingTouched,
      membersByTeam: await loadTeamMemberIds(nextAccessIds), assigneeId: data.assigneeId !== undefined ? data.assigneeId : old.assigneeId,
    });
    if (collabPlan.error) throw new AppError(collabPlan.error.message, collabPlan.error.status, collabPlan.error.code);
  }

  // Keep the lifecycle timestamp authoritative for analytics. Client approval closes
  // tickets through this patch path; without this field the live status becomes CLOSED
  // while the period-based "closed" KPI remains zero.
  if (data.status === 'CLOSED' && old.status !== 'CLOSED') data.closedAt = new Date();
  else if (data.status && data.status !== 'CLOSED' && old.status === 'CLOSED') data.closedAt = null;

  const t = await prisma.$transaction(async (tx) => {
    const updated = await tx.ticket.update({ where: { id: old.id }, data });
    if (teamIds || (data.teamId !== undefined && data.teamId !== old.teamId)) {
      // Diff instead of delete-all so the people who routed the ticket keep their `addedById` trail (and their visibility).
      const wanted = accessTeamIdsFor(updated.teamId, teamIds !== undefined ? teamIds : existingParticipants);
      await tx.ticketTeamAccess.deleteMany({ where: { ticketId: old.id, teamId: { notIn: wanted.length ? wanted : ['__none__'] } } });
      for (const teamId of wanted) {
        const accessRole = teamId === updated.teamId ? 'OWNER' : 'PARTICIPANT';
        await tx.ticketTeamAccess.upsert({
          where: { ticketId_teamId: { ticketId: old.id, teamId } },
          create: { ticketId: old.id, teamId, accessRole, addedById: ctx.currentUser.id },
          update: { accessRole },
        });
      }
    }
    if (collabPlan && (collabPlan.added.length || collabPlan.removed.length)) {
      if (collabPlan.removed.length) await tx.ticketCollaborator.deleteMany({ where: { ticketId: old.id, userId: { in: collabPlan.removed } } });
      if (collabPlan.added.length) await tx.ticketCollaborator.createMany({ data: collabPlan.added.map((userId) => ({ ticketId: old.id, userId, addedById: ctx.currentUser.id })), skipDuplicates: true });
    }
    await syncTaskFromTicket(tx, updated, { prevAssigneeId: old.assigneeId, changed: [...Object.keys(data), ...(teamIds ? ['teamIds'] : [])], actor: ctx.currentUser });
    if (collabPlan) await syncCollaboratorsToTask(tx, old.id, { removed: collabPlan.removed, keepUserId: updated.assigneeId }); // collaborators share the ticket's task with the assignee
    return updated;
  });
  if (t.assigneeId && t.assigneeId !== old.assigneeId) {
    await notifyAssignment({ userId: t.assigneeId, actor: ctx.currentUser, title: `${t.key} — ${t.title}`, kind: 'ticket', href: ticketUrl(t) });
  }
  {
    const oldIds = (old.teamAccesses || []).map((a) => a.teamId);
    const newIds = routingTouched ? nextAccessIds : oldIds;
    const nextCollabIds = collabPlan ? collabPlan.ids : currentCollabIds;
    const names = await loadNames({ userIds: [old.assigneeId, t.assigneeId, ...currentCollabIds, ...nextCollabIds], teamIds: [...oldIds, ...newIds, old.teamId, t.teamId], projectIds: [old.projectId, t.projectId] });
    const events = diffTicketEvents({ old, updated: t, oldTeamIds: oldIds, newTeamIds: newIds, oldCollaboratorIds: currentCollabIds, newCollaboratorIds: nextCollabIds, names });
    if (autoUnassigned) events.forEach((e) => { if (e.type === 'ASSIGNEE') e.note = 'Cleared automatically: not a member of the new team'; });
    events.forEach((e) => { if (e.type === 'COLLABORATOR' && e.fromValue && collabPlan?.autoRemoved.includes(e.fromValue)) e.note = 'Removed automatically: not a member of the ticket’s team(s) any more'; });
    await recordTicketEvents(prisma, t.id, ctx.currentUser.id, events);
    if (routingTouched) { // teams added to the ticket: every member of the newly added teams is notified by email too
      const addedTeams = [...new Set([t.teamId, ...newIds])].filter((id) => id && !oldIds.includes(id) && id !== old.teamId);
      await notifyTeams({ teamIds: addedTeams, actorId: ctx.currentUser.id, exclude: [t.assigneeId, ...(collabPlan?.added || [])], title: `${t.key} was sent to your team: ${t.title}`, body: `${ctx.currentUser.name || ctx.currentUser.email} added your team to ticket ${t.key} ("${t.title}", priority ${String(t.priority || 'MEDIUM').toLowerCase()}).\nOpen it to pick it up or assign it to someone on your team.`, href: ticketUrl(t) });
    }
  }
  if (descChanged || titleChanged) { // same audience as a comment: assignee, collaborators, earlier commenters, uncovered teams (clients only see client-visible tickets)
    const earlier = await prisma.comment.findMany({ where: { ticketId: t.id, visibility: { not: 'INTERNAL' } }, select: { authorId: true }, distinct: ['authorId'] });
    const ids = [t.assigneeId, t.requesterId, ...(old.collaborators || []).map((c) => c.userId), ...earlier.map((e) => e.authorId)].filter(Boolean);
    ids.push(...await uncoveredTeamPeople(t, ids, ctx.currentUser.id));
    const who = ctx.currentUser.name || ctx.currentUser.email;
    await notifyPeople({
      userIds: ids, actorId: ctx.currentUser.id, type: 'SYSTEM', title: `${t.key} was edited: ${t.title}`, href: ticketUrl(t),
      body: `${who} edited the ${descChanged ? 'description' : 'title'} of \"${t.title}\" (${t.key}).${descChanged ? `\nNew description:\n\"${String(t.description || '(cleared)').replace(/\[\[img:[a-z0-9-]+\]\]/gi, '[image]').slice(0, 300)}\"` : ''}`,
    });
  }
  if (collabPlan?.added.length) await mailCollaborators(ctx, t, collabPlan.added, nextAccessIds);
  if (collabPlan?.removed.length) await notifyPeople({ userIds: collabPlan.removed.filter((id) => id !== t.assigneeId), actorId: ctx.currentUser.id, type: 'SYSTEM', title: `You are no longer a collaborator on ${t.key}`, body: `${ctx.currentUser.name || ctx.currentUser.email} removed you as a collaborator on "${t.title}" (${t.key}).`, href: '/tickets', email: false });
  await ticketLog(ctx, t, 'updated', autoUnassigned ? `Updated ticket ${t.key} (team changed, assignee cleared because they are not in the new team)` : `Updated ticket ${t.key}`);
  if (data.status === 'CLOSED' && old.status !== 'CLOSED') game.onTicketClosed(t.id);
  if (data.status && data.status !== old.status) {
    const approvedFromReview = isRequester && old.status === 'REVIEW_TEST' && data.status === 'CLOSED';
    const actorName = ctx.currentUser.name || ctx.currentUser.email;
    if (isRequester) {
      // The person who raised it acted (approved, sent back, or closed/reopened it directly): tell the team side. Previously a direct
      // close from any other status fell into the "tell the requester" branch, which is the actor, so nobody got mail.
      const closed = data.status === 'CLOSED';
      const extra = [old.assigneeId, ...await uncoveredTeamPeople(t, [t.assigneeId, old.assigneeId, ...(old.collaborators || []).map((c) => c.userId)], ctx.currentUser.id)];
      await notifyTicket(ctx, t, {
        extra,
        title: approvedFromReview ? `${t.key}: ${ctx.isInternal ? 'requester' : 'client'} approved the work` : closed ? `${t.key} was closed by ${actorName}` : old.status === 'REVIEW_TEST' ? `${t.key}: ${ctx.isInternal ? 'requester' : 'client'} sent back the work` : `${t.key} is now ${nice(data.status)}`,
        body: approvedFromReview ? `${actorName} approved the work on \"${t.title}\" (${t.key}). The ticket is now closed.`
          : closed ? `${actorName}, who raised \"${t.title}\" (${t.key}), closed it${old.status !== 'REVIEW_TEST' ? ` directly from ${nice(old.status)}` : ''}. No further action is needed.`
          : old.status === 'REVIEW_TEST' ? `${actorName} asked for changes on \"${t.title}\" (${t.key}). Please check the latest comment and continue.`
          : `${actorName} moved \"${t.title}\" (${t.key}) from ${nice(old.status)} to ${nice(data.status)}.`,
      });
    } else if (ctx.isInternal) {
      // Team side moved it: the requester hears (even when they are also the assignee and another collaborator acted).
      await notifyTicket(ctx, t, {
        toRequester: true, requesterIsEmployee: reqEmp,
        title: data.status === 'REVIEW_TEST' ? `${t.key} is ready for your review` : data.status === 'REVIEW_HELP' ? `${t.key} needs more information from you` : `${t.key} is now ${nice(data.status)}`,
        body: data.status === 'REVIEW_HELP' ? `The team needs more information to continue on \"${t.title}\" (${t.key}). Please open the ticket and reply in the comments.` : data.status === 'REVIEW_TEST' ? `The team has finished work on \"${t.title}\" (${t.key}). Please review it, then approve it to close the ticket or send it back with a comment on what to change.` : `\"${t.title}\" (${t.key}) is now ${nice(data.status)}.`,
      });
      // When it is closed by staff, the rest of the team side (collaborators, other teams) is told too.
      if (data.status === 'CLOSED') await notifyTicket(ctx, t, { extra: await uncoveredTeamPeople(t, [t.assigneeId, ...(old.collaborators || []).map((c) => c.userId)], ctx.currentUser.id), title: `${t.key} was closed by ${actorName}`, body: `${actorName} closed \"${t.title}\" (${t.key}).` });
    } else {
      await notifyTicket(ctx, t, { extra: [old.assigneeId], title: `${t.key}: client ${data.status === 'CLOSED' ? 'approved' : 'sent back'} the work`, body: `${actorName} ${data.status === 'CLOSED' ? 'approved the work on' : 'asked for changes on'} \"${t.title}\" (${t.key}).${data.status === 'CLOSED' ? ' The ticket is now closed.' : ' Please check the latest comment and continue.'}` });
    }
  }
  return { ...t, autoUnassigned, collaboratorsDropped: collabPlan?.autoRemoved.length || 0, requesterIsEmployee: reqEmp };
}

// Per-ticket history: who changed what, and when. Clients only get client-visible events (status shown in client wording).
export async function getTicketHistory(ctx, id) {
  const t = await loadVisibleTicket(ctx, id);
  const rows = await prisma.ticketEvent.findMany({ where: { ticketId: t.id }, orderBy: { createdAt: 'desc' }, take: 300 });
  const events = ctx.can('ticket.view_internal') ? rows : clientView([...rows].reverse()).reverse();
  const actorIds = [...new Set(events.map((e) => e.actorId).filter(Boolean))];
  const people = actorIds.length
    ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true, email: true, memberships: { where: { isActive: true }, select: { role: true, organization: { select: { type: true } } } } } })
    : [];
  const byId = Object.fromEntries(people.map((u) => {
    const m = u.memberships.find((x) => x.organization?.type === 'INTERNAL') || u.memberships[0];
    return [u.id, { id: u.id, name: u.name, email: u.email, role: m?.role || null }];
  }));
  return events.map((e) => ({ ...e, actor: e.actorId ? byId[e.actorId] || null : null }));
}

export async function listTicketComments(ctx, id) {
  const t = await loadVisibleTicket(ctx, id);
  const rows = await prisma.comment.findMany({
    where: { ticketId: t.id, ...(ctx.can('ticket.view_internal') ? {} : { visibility: 'CLIENT' }) },
    orderBy: { createdAt: 'asc' }, include: { ...authorSelect, ...withFiles, ...reactionInclude },
  });
  return rows.map(shapeComment); // replies point at their parent with parentId; reactions are grouped per emoji
}

// Delete a ticket raised by mistake. Managers/admins: any visible ticket. The requester: only while it is still untouched.
export async function deleteTicket(ctx, id) {
  const t = await loadVisibleTicket(ctx, id);
  const othersCommented = (await prisma.comment.count({ where: { ticketId: t.id, authorId: { not: ctx.currentUser.id } } })) > 0;
  if (!canDeleteTicket({ canDeleteAny: ctx.can('ticket.delete'), isRequester: t.requesterId === ctx.currentUser.id, status: t.status, assigneeId: t.assigneeId, othersCommented })) {
    throw new AppError('You can delete a ticket you raised only while it is still Open, unassigned and without replies. Ask a manager to delete it.', 403, 'TICKET_NOT_DELETABLE');
  }
  const files = await prisma.attachment.findMany({ where: { OR: [{ ticketId: t.id }, { chatRoom: { ticketId: t.id } }] }, select: { storageKey: true } }); // includes files sent in the ticket's chat
  const detached = await prisma.task.count({ where: { ticketId: t.id, autoCreated: false } });
  await prisma.$transaction([
    prisma.task.deleteMany({ where: { ticketId: t.id, autoCreated: true } }), // its mirror task goes with it; manual tasks are kept, detached
    prisma.ticket.delete({ where: { id: t.id } }),
  ]);
  await Promise.all(files.map((f) => discard(storagePath(f.storageKey))));
  await ticketLog(ctx, t, 'deleted', `Deleted ticket ${t.key}: ${t.title}`);
  if (t.assigneeId || (t.collaborators || []).length) await notifyPeople({ userIds: [t.assigneeId, ...(t.collaborators || []).map((c) => c.userId)].filter(Boolean), actorId: ctx.currentUser.id, type: 'SYSTEM', title: `${t.key} was deleted`, body: `${ctx.currentUser.name || ctx.currentUser.email} deleted it (${t.title}).`, href: '/tickets' });
  return { detachedTasks: detached };
}

// Everyone who can open the ticket (clients included) can see the work items behind it, read-only. Internal comments stay internal.
export async function listTicketTasks(ctx, id) {
  const t = await loadVisibleTicket(ctx, id);
  return prisma.task.findMany({
    where: { ticketId: t.id, autoCreated: false }, orderBy: { createdAt: 'asc' }, // the auto-created mirror record is plumbing, never shown
    select: {
      id: true, title: true, description: true, status: true, priority: true, dueDate: true, createdAt: true, completedAt: true, parentId: true, autoCreated: true,
      team: { select: { id: true, name: true } }, assignees: { select: { user: { select: { id: true, name: true, email: true } } } },
    },
  });
}

// Client review of one task: approve it, or send it back with what to change. The last approval closes the ticket.
export async function reviewTicketTask(ctx, ticketId, taskId, input) {
  const t = await loadVisibleTicket(ctx, ticketId);
  if (ctx.isInternal || ticketEditScope(ctx, t) !== 'client') throw new AppError('Only the client who raised this ticket can review its tasks.', 403, 'CLIENT_ONLY');
  const { decision, note } = input;
  const out = await reviewTaskAsClient({ ticket: t, taskId, decision, note, actor: ctx.currentUser });
  return { task: { id: out.task.id, status: out.task.status }, ticketStatus: out.ticket.status, allApproved: !!out.allApproved, closed: !!out.closed };
}

export async function listTicketAttachments(ctx, id) {
  const t = await loadVisibleTicket(ctx, id);
  return prisma.attachment.findMany({ where: { ticketId: t.id, inline: false, commentId: null }, orderBy: { createdAt: 'desc' }, select: { id: true, originalName: true, mimeType: true, size: true, createdAt: true, uploadedById: true } });
}

/** Mentioned people who may legitimately see this ticket (never the author; internal notes only reach employees). */
async function resolveMentionUsers(t, mentionIds, internalNote, actorId) {
  if (!mentionIds?.length) return [];
  const teamIds = [...new Set([t.teamId, ...(t.teamAccesses || []).map((a) => a.teamId)].filter(Boolean))];
  const directIds = [t.requesterId, t.assigneeId, ...(t.collaborators || []).map((x) => x.userId)].filter(Boolean);
  const users = await prisma.user.findMany({
    where: {
      id: { in: mentionIds },
      OR: [
        { id: { in: directIds } },
        { memberships: { some: { isActive: true, organizationId: t.organizationId } } },
        { memberships: { some: { isActive: true, role: 'PLATFORM_ADMIN', organization: { type: 'INTERNAL', isActive: true } } } },
        ...(teamIds.length ? [{ memberships: { some: { isActive: true, organization: { type: 'INTERNAL', isActive: true }, teamMemberships: { some: { teamId: { in: teamIds } } } } } }] : []),
      ],
    },
    select: { id: true, name: true, email: true },
  });
  let out = users.filter((u) => u.id !== actorId);
  if (internalNote) { const emp = await employeeIdSet(out.map((u) => u.id)); out = out.filter((u) => emp.has(u.id)); }
  return out;
}

export async function addTicketComment(ctx, id, input) {
  const t = await loadVisibleTicket(ctx, id);
  const { attachmentIds = [], mentionIds = [], parentId: wantedParent, ...data } = input;
  // A reply: the parent must be a comment of this ticket that the person can see. A reply to an internal note stays internal.
  let parent = null; let parentId = null;
  if (wantedParent) {
    ({ parent, parentId } = await resolveParent(prisma, { where: { ticketId: t.id }, parentId: wantedParent, canSeeInternal: ctx.can('ticket.view_internal') }));
    data.visibility = replyVisibility(parent.visibility, data.visibility);
  }
  if (data.visibility === 'INTERNAL' && !ctx.can('ticket.comment_internal')) throw new AppError('Internal comment permission required', 403);
  let c = await prisma.comment.create({ data: { ...data, ticketId: t.id, authorId: ctx.currentUser.id, parentId }, include: authorSelect });
  if (ctx.isInternal) game.onComment(ctx.currentUser.id, 'ticket', t.id, c.id);
  const linked = await attachToComment(prisma, { commentId: c.id, body: data.body, attachmentIds, where: { ticketId: t.id }, userId: ctx.currentUser.id });
  if (linked) c = await prisma.comment.findUnique({ where: { id: c.id }, include: { ...authorSelect, ...withFiles } });
  else c = { ...c, attachments: [] };
  c = { ...c, reactions: [] };
  await recordTicketEvents(prisma, t.id, ctx.currentUser.id, [{ type: 'COMMENT', fromValue: parent ? parent.id : null, toValue: c.id, note: (data.body || `Shared ${linked} file${linked === 1 ? '' : 's'}`).slice(0, 140), clientVisible: data.visibility === 'CLIENT' }]);
  await logActivity({
    actorId: ctx.currentUser.id, organizationId: t.organizationId, entityType: 'ticket', entityId: t.id,
    action: 'commented', summary: `${parent ? 'Reply' : 'Comment'} added to ${t.key}`,
    metadata: { visibility: data.visibility === 'INTERNAL' ? 'INTERNAL' : t.visibility, requesterId: t.requesterId },
  });
  {
    const internalNote = data.visibility === 'INTERNAL';
    const earlier = await prisma.comment.findMany({ where: { ticketId: t.id, ...(internalNote ? {} : { visibility: { not: 'INTERNAL' } }) }, select: { authorId: true }, distinct: ['authorId'] });
    let ids = [t.assigneeId, t.requesterId, ...(t.collaborators || []).map((c) => c.userId), ...earlier.map((e) => e.authorId)].filter(Boolean);
    if (!t.assigneeId) { // nobody owns it yet: the team's people (or admins) hear about it
      const teamIds = [t.teamId, ...(t.teamAccesses || []).map((a) => a.teamId)].filter(Boolean);
      ids.push(...(teamIds.length ? await findTeamManagers(teamIds) : await findTriagers()).map((u) => u.id));
    }
    // Self-raised + self-assigned (or any case where the author is the only stakeholder): still reach every participating team nobody is engaged from.
    ids.push(...await uncoveredTeamPeople(t, ids, ctx.currentUser.id));
    if (!ids.some((id) => id !== ctx.currentUser.id)) ids.push(...(await findTriagers()).map((u) => u.id)); // last resort: an admin hears about it
    if (internalNote) { const emp = await employeeIdSet(ids); ids = ids.filter((id) => emp.has(id)); } // internal notes never reach clients
    const commentBody = `${ctx.currentUser.name || ctx.currentUser.email} ${internalNote ? 'added an internal note on' : 'commented on'} \"${t.title}\" (${t.key}):\n\"${(data.body || `Sent ${linked} file${linked === 1 ? '' : 's'}`).slice(0, 200)}\"`;
    // Resolve mentions only to people who already have legitimate access to this ticket.
    // Existing recipients receive the normal comment email once; only additional mentions get a separate MENTION email.
    const validMentions = (await resolveMentionUsers(t, mentionIds, internalNote, ctx.currentUser.id)).map((u) => u.id);
    // A reply tells the person being replied to once, with its own subject, instead of the general comment notice.
    let replyIds = [];
    if (parent && parent.authorId !== ctx.currentUser.id) {
      replyIds = [parent.authorId];
      if (internalNote) { const emp = await employeeIdSet(replyIds); replyIds = replyIds.filter((x) => emp.has(x)); } // never a client, for an internal reply
      ids = ids.filter((x) => !replyIds.includes(x));
    }
    await notifyPeople({ userIds: ids, actorId: ctx.currentUser.id, type: 'COMMENT', title: `${internalNote ? 'New internal note' : 'New comment'} on ${t.key}: ${t.title}`, href: ticketUrl(t), body: commentBody });
    if (replyIds.length) await notifyPeople({ userIds: replyIds, actorId: ctx.currentUser.id, type: 'COMMENT', title: `${ctx.currentUser.name || ctx.currentUser.email} replied to your comment on ${t.key}: ${t.title}`, href: ticketUrl(t), body: commentBody });
    const extraMentions = validMentions.filter((uid) => !ids.includes(uid) && !replyIds.includes(uid));
    if (extraMentions.length) await notifyPeople({ userIds: extraMentions, actorId: ctx.currentUser.id, type: 'MENTION', title: `${ctx.currentUser.name || ctx.currentUser.email} mentioned you on ${t.key}`, href: ticketUrl(t), body: commentBody });
  }
  return c;
}

// The comment must belong to this ticket and be one the person can see (clients never reach internal notes).
const visibleComment = (ctx, t, commentId, extra = {}) => prisma.comment.findFirst({ where: { id: commentId, ticketId: t.id, ...(ctx.can('ticket.view_internal') ? {} : { visibility: 'CLIENT' }) }, ...extra });

/** Edit your own comment or reply. The old text goes to the ticket history; the thread shows \"edited\". Files sent with it stay. */
export async function editTicketComment(ctx, id, commentId, input) {
  const t = await loadVisibleTicket(ctx, id);
  const c = await visibleComment(ctx, t, commentId, { include: withFiles });
  if (!c) throw new AppError('Comment not found', 404);
  if (!canEditThreadComment(c, ctx.currentUser.id)) throw new AppError('You can only edit your own comments.', 403, 'COMMENT_AUTHOR_ONLY');
  const body = input.body;
  if (!body && !(c.attachments || []).length) throw new AppError('A comment cannot be empty.', 400, 'COMMENT_EMPTY');
  if (body === c.body) throw new AppError('Nothing changed.', 400, 'COMMENT_UNCHANGED');
  await attachToComment(prisma, { commentId: c.id, body, attachmentIds: [], where: { ticketId: t.id }, userId: ctx.currentUser.id }); // a screenshot pasted while editing
  const updated = await prisma.comment.update({ where: { id: c.id }, data: { body, editedAt: new Date() }, include: { ...authorSelect, ...withFiles, ...reactionInclude } });
  const internalNote = c.visibility === 'INTERNAL';
  await recordTicketEvents(prisma, t.id, ctx.currentUser.id, [{ type: 'COMMENT_EDITED', fromValue: c.body.slice(0, 1000), toValue: c.id, note: body.slice(0, 140), clientVisible: !internalNote }]);
  await logActivity({ actorId: ctx.currentUser.id, organizationId: t.organizationId, entityType: 'ticket', entityId: t.id, action: 'comment_edited', summary: `Comment edited on ${t.key}`, metadata: { visibility: internalNote ? 'INTERNAL' : t.visibility, requesterId: t.requesterId } });
  // Only people newly @-mentioned by the edit are told.
  const fresh = newMentions(c.body, await resolveMentionUsers(t, input.mentionIds, internalNote, ctx.currentUser.id));
  if (fresh.length) await notifyPeople({ userIds: fresh.map((u) => u.id), actorId: ctx.currentUser.id, type: 'MENTION', title: `${ctx.currentUser.name || ctx.currentUser.email} mentioned you on ${t.key}`, href: ticketUrl(t), body: `${ctx.currentUser.name || ctx.currentUser.email} mentioned you in a comment on "${t.title}" (${t.key}):\n"${body.slice(0, 200)}"` });
  return shapeComment(updated);
}

/** Add or take back my emoji on a comment or reply. Returns that comment's grouped reactions. */
export async function toggleTicketCommentReaction(ctx, id, commentId, emoji) {
  const t = await loadVisibleTicket(ctx, id);
  const c = await visibleComment(ctx, t, commentId, { select: { id: true } });
  if (!c) throw new AppError('Comment not found', 404);
  return toggleCommentReaction(prisma, { commentId: c.id, userId: ctx.currentUser.id, emoji });
}

/** Which side (EMPLOYEE / CLIENT) of the signed-in person can open this ticket?
 *  One email can be both an employee and a client; a notification link must open the ticket on the side that can see it. */
export async function ticketAccessModes(ctx, id) {
  const t = await prisma.ticket.findUnique({ where: { id: String(id) }, include: { teamAccesses: { select: { teamId: true, accessRole: true, addedById: true } }, collaborators: { select: { userId: true } } } });
  const visibleIn = [];
  if (t) {
    for (const mode of MODES) {
      const c = await loadContextByUserId(ctx.currentUser.id, mode);
      if (c && canViewTicket(c, t) && !visibleIn.includes(mode)) visibleIn.push(mode);
    }
  }
  return { visibleIn };
}
