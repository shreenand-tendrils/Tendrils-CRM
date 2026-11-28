import { z } from 'zod';
import { Priority, ProjectStatus, TaskStatus, TicketStatus, TicketProgress, Visibility } from './enums.js';

const en = (values) => z.enum(values);

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * ROOT-CAUSE FIX: accept BOTH `YYYY-MM-DD` (HTML <input type="date">) and full
 * ISO datetimes, and always output a JS Date. Empty string => undefined (create)
 * or null (update, clears the field).
 */
const dateCore = z
  .string()
  .trim()
  .refine((v) => DATE_ONLY.test(v) || ISO_DATETIME.test(v), 'Invalid date (use YYYY-MM-DD or ISO datetime)')
  .transform((v) => new Date(DATE_ONLY.test(v) ? `${v}T00:00:00.000Z` : v))
  .refine((d) => !Number.isNaN(d.getTime()), 'Invalid date');

// Reject calendar overflow like 2026-02-31 (JS silently rolls it to March 3).
const realCalendarDay = z.string().refine((v) => {
  if (!DATE_ONLY.test(v.trim())) return true;
  const [y, m, d] = v.trim().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}, 'Invalid calendar date');

const dateStr = realCalendarDay.pipe(dateCore);
// Due dates are deadlines, not historical dates. Compare calendar days in UTC so
// HTML date inputs behave consistently regardless of the server's timezone.
const dueDateStr = dateStr.refine((d) => {
  const today = new Date();
  const todayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const dueStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return dueStart >= todayStart;
}, 'Due date cannot be in the past. Choose today or a future date.');
const emptyTo = (val) => (v) => (v === '' ? val : v);
const optDate = z.preprocess(emptyTo(undefined), dateStr.optional());
const optDueDate = z.preprocess(emptyTo(undefined), dueDateStr.optional());
const nullDate = z.preprocess(emptyTo(null), dateStr.nullable().optional());
const nullDueDate = z.preprocess(emptyTo(null), dueDateStr.nullable().optional());

const id = z.string().min(1);
const optId = id.optional();
const idList = z.array(id).max(25);
const nullId = z.preprocess((v) => (v === '' ? null : v), id.nullable()).optional();

export const organizationCreate = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().min(2).max(80).regex(/^[a-z0-9-]+$/, 'Use lowercase letters, numbers and dashes'),
});

export const projectCreate = z.object({
  name: z.string().trim().min(2).max(160),
  description: z.string().optional(),
  organizationId: id,
  status: en(ProjectStatus).default('ACTIVE'),
  startDate: optDate,
  dueDate: optDueDate,
  memberIds: idList.optional(),
  teamIds: idList.optional(),
});

export const taskCreate = z.object({
  title: z.string().trim().min(2).max(220),
  description: z.string().optional(),
  organizationId: id,
  projectId: optId,
  ticketId: optId,
  parentId: optId,
  teamId: optId,
  teamIds: idList.optional(),
  assigneeId: optId,
  assigneeIds: idList.optional(),
  priority: en(Priority).default('MEDIUM'),
  status: en(TaskStatus).default('TODO'),
  dueDate: optDueDate,
});

export const taskUpdate = z.object({
  title: z.string().trim().min(2).max(220).optional(),
  description: z.string().nullable().optional(),
  status: en(TaskStatus).optional(),
  priority: en(Priority).optional(),
  assigneeId: nullId,
  assigneeIds: idList.optional(),
  dueDate: nullDate, // past-date rule enforced in service (unchanged overdue dates stay editable)
  position: z.number().int().min(0).optional(),
  teamId: nullId,
  teamIds: idList.optional(),
  parentId: nullId,
});

export const ticketCreate = z.object({
  title: z.string().trim().min(3).max(220),
  description: z.string().optional(),
  organizationId: id,
  projectId: optId,
  priority: en(Priority).default('MEDIUM'),
  visibility: en(Visibility).default('CLIENT'),
  assigneeId: optId,
  teamId: optId,
  teamIds: idList.optional(),
  collaboratorIds: idList.optional(),
  dueDate: optDueDate,
});

export const ticketUpdate = z.object({
  title: z.string().trim().min(3).max(220).optional(),
  description: z.string().nullable().optional(),
  status: en(TicketStatus).optional(),
  progress: en(TicketProgress).optional().nullable(),
  priority: en(Priority).optional(),
  visibility: en(Visibility).optional(),
  assigneeId: nullId,
  teamId: nullId,
  teamIds: idList.optional(),
  collaboratorIds: idList.optional(),
  projectId: nullId,
  dueDate: nullDate,
});

export const commentCreate = z.object({
  body: z.string().trim().max(10000).default(''),
  visibility: en(Visibility).default('CLIENT'),
  attachmentIds: z.array(z.string().min(1).max(64)).max(12).optional(), // files uploaded for this comment (see POST /files with inline=1)
  mentionIds: z.array(id).max(10).optional(),
  parentId: id.optional(), // set when this is a reply to another comment (Reddit-style thread)
}).refine((v) => v.body.length > 0 || (v.attachmentIds || []).length > 0, { message: 'Write something or attach a file', path: ['body'] });

// Edit your own comment or reply: new text (and any new @mentions). Files sent with the comment stay as they are.
export const commentEdit = z.object({
  body: z.string().trim().max(10000).default(''),
  mentionIds: z.array(id).max(10).optional(),
});

export const teamCreate = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().regex(/^[a-z0-9-]+$/, 'Use lowercase letters, numbers and dashes'),
  organizationId: id,
  description: z.string().optional(),
});

export const projectMembersSet = z.object({ memberIds: idList, leadId: optId, teamIds: idList.optional() });
export const userRename = z.object({ name: z.string().trim().min(2, 'Name must be at least 2 characters').max(120) });
export const projectRequest = z.object({ name: z.string().trim().min(2).max(160), description: z.string().optional(), organizationId: id, startDate: optDate, dueDate: optDueDate, teamIds: idList.optional() });

export const chatMessageCreate = z.object({
  body: z.string().trim().max(4000),
  attachmentIds: z.array(id).max(6).optional(), // files uploaded to the room first; a message needs text or at least one file
  replyToId: optId, // reply to a specific message in the same room
  mentionIds: z.array(id).max(10).optional(), // people "pinged" with @name: they get a notification (and an email if offline)
}).refine((v) => v.body.length > 0 || (v.attachmentIds || []).length > 0, { message: 'Write a message or attach a file', path: ['body'] });
export const chatReactionSet = z.object({ emoji: z.string().min(1).max(8) });
export const chatMessageEdit = z.object({ body: z.string().trim().min(1).max(4000) });

export const dailyUpdateUpsert = z.object({
  date: optDate, // YYYY-MM-DD from the user's local calendar; defaults to today (UTC)
  yesterday: z.string().trim().min(2).max(5000),
  today: z.string().trim().min(2).max(5000),
  blockers: z.preprocess(emptyTo(undefined), z.string().trim().max(5000).optional()),
  projectId: optId,
});

export const dmCreate = z.object({ userId: id });

const ROLES = ['PLATFORM_ADMIN', 'EMPLOYEE', 'CLIENT_ADMIN', 'CLIENT_MEMBER'];
const email = z.string().trim().toLowerCase().email().max(200);
// Manual provisioning (admin adds the person directly; they can sign in with Google straight away).
export const memberInvite = z.object({
  email,
  name: z.preprocess(emptyTo(undefined), z.string().trim().min(1).max(120).optional()),
  organizationId: id,
  role: z.enum(ROLES),
  teamIds: idList.optional(), // internal workspaces only: a member can belong to several teams
  notify: z.boolean().default(true), // send a "you now have access" email
});
// Email invitation: nothing is granted until the person signs in with Google using this exact (verified) email.
export const invitationCreate = z.object({
  email,
  organizationId: id,
  role: z.enum(ROLES),
  teamIds: idList.optional(),
});
export const memberTeamsSet = z.object({ teamIds: idList });
export const teamMembersSet = z.object({ membershipIds: z.array(id).max(200) });
export const projectUpdateCreate = z.object({
  title: z.string().trim().min(2).max(160),
  body: z.string().trim().min(2).max(5000),
});
export const memberUpdate = z
  .object({ role: z.enum(ROLES).optional(), isActive: z.boolean().optional() })
  .refine((v) => v.role !== undefined || v.isActive !== undefined, 'Nothing to change');

export const taskClientReview = z.object({ decision: z.enum(['APPROVE', 'CHANGES']), note: z.string().trim().max(2000).optional() });
