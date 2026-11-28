import nodemailer from 'nodemailer';
import { prisma } from '../db.js';
// All dates shown to people are mm/dd/yy (date-only values are UTC midnight, so format them in UTC).
const ddmmyy = (v) => { const d = new Date(v); if (Number.isNaN(d.getTime())) return '—'; const p = (n) => String(n).padStart(2, '0'); return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${p(d.getUTCFullYear() % 100)}`; };

let transporter;
const configured = () => process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS;
const webBase = () => (process.env.WEB_ORIGIN || 'http://localhost:5173').split(',')[0].trim().replace(/\/$/, '');
const esc = (s = '') => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

async function sendMail({ to, subject, text, html, raw = false }) {
  if (!configured()) {
    console.warn('[mail] SMTP not configured; in-app notification remains available.');
    return { sent: false };
  }
  if (!raw && typeof to === 'string') {
    try { const u = await prisma.user.findUnique({ where: { email: to.toLowerCase() }, select: { workEmail: true } }); if (u?.workEmail) to = u.workEmail; } catch { /* fall back to login email */ }
  }
  transporter ??= nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return transporter.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text, html });
}

export function sendAssignmentEmail({ to, assigneeName, itemTitle, itemType, href, actorName }) {
  const url = `${webBase()}${href || ''}`;
  const who = actorName ? `${actorName} assigned` : 'You have been assigned';
  const line = `${who} you ${itemType === 'task' ? 'a task' : `a ${itemType || 'work item'}`}: ${itemTitle}`;
  return sendMail({
    to,
    subject: `[Tendrils] New ${itemType || 'item'} assigned to you: ${itemTitle}`,
    text: `Hi ${assigneeName || 'there'},\n\n${line}.\n\nOpen it here: ${url}\n\nPlease review the details and update the status as you progress.\n\n— Tendrils Operations`,
    html: wrapBase(`<p>Hi ${esc(assigneeName || 'there')},</p><p>${esc(line)}.</p>${btnBase(url, `Open ${itemType || 'item'}`)}<p style="color:#555">Please review the details and keep the status updated as you progress.</p>`),
  });
}

/** Someone was added as a collaborator on a ticket (alongside its assignee, possibly from another team). */
export function sendCollaboratorEmail({ to, name, actorName, ticket, assigneeName, teamNames = [], collaboratorNames = [], href }) {
  const url = `${webBase()}${href || ''}`;
  const who = actorName || 'A teammate';
  const due = ticket.dueDate ? ddmmyy(ticket.dueDate) : 'No due date';
  const priority = String(ticket.priority || 'MEDIUM').toLowerCase();
  const rows = [
    ['Ticket', `${ticket.key} — ${ticket.title}`],
    ['Priority', priority.charAt(0).toUpperCase() + priority.slice(1)],
    ['Due', due],
    ['Team', teamNames.length ? teamNames.join(' + ') : 'Not routed yet'],
    ['Assignee', assigneeName || 'Unassigned'],
    ...(collaboratorNames.length ? [['Also collaborating', collaboratorNames.join(', ')]] : []),
  ];
  const note = 'As a collaborator you can open the ticket, comment and update its status alongside the assignee. You will be notified about new comments and status changes.';
  return sendMail({
    to,
    subject: `[Tendrils] You were added as a collaborator on ${ticket.key}: ${ticket.title}`,
    text: `Hi ${name || 'there'},\n\n${who} added you as a collaborator on ticket ${ticket.key}.\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${note}\n\nOpen the ticket: ${url}\n\n— Tendrils Operations`,
    html: wrap(`<h3 style="margin:0 0 8px">You were added as a collaborator</h3><p>Hi ${esc(name || 'there')},</p><p><b>${esc(who)}</b> added you as a collaborator on <b>${esc(ticket.key)}</b>.</p><table style="border-collapse:collapse;margin:8px 0">${rows.map(([k, v]) => `<tr><td style="padding:3px 14px 3px 0;color:#666;vertical-align:top">${esc(k)}</td><td style="padding:3px 0"><b>${esc(v)}</b></td></tr>`).join('')}</table><p style="color:#555">${esc(note)}</p>${btn(url, 'Open ticket')}`),
  });
}

export function sendDailyUpdateEmail({ to, userName, date, yesterday, today, blockers }) {
  const blk = blockers?.trim() || 'None';
  return sendMail({
    to,
    subject: `Daily update — ${userName} (${date})`,
    text: `${userName} posted a daily update for ${date}\n\nDone:\n${yesterday}\n\nPlanned:\n${today}\n\nBlockers:\n${blk}\n\n${webBase()}/admin`,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px"><h3>${esc(userName)} — daily update (${esc(date)})</h3>
<p><b>Done</b><br>${esc(yesterday).replace(/\n/g, '<br>')}</p><p><b>Planned</b><br>${esc(today).replace(/\n/g, '<br>')}</p>
<p><b>Blockers</b><br>${esc(blk).replace(/\n/g, '<br>')}</p><p><a href="${webBase()}/admin">Open admin console</a></p></div>`,
  });
}

function btnBase(href, label){ return btn(href, label); }
function wrapBase(inner){ return wrap(inner); }
const btn = (href, label) => `<p><a href="${esc(href)}" style="background:#5746e8;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">${esc(label)}</a></p>`;
const wrap = (inner) => `<div style="font-family:Arial,sans-serif;max-width:560px;line-height:1.5">${inner}<p style="color:#888;font-size:12px">— Tendrils Operations</p></div>`;
const fireAndLog = (p) => p.catch((e) => console.error('Email send failed:', e.message));
export const emailEnabled = configured;

/** Invitation: nothing is granted until they sign in with Google using THIS email address. */
export function sendInviteEmail({ to, inviterName, orgName, roleLabel, isClient, expiresAt }) {
  const url = webBase();
  const what = isClient ? `follow your projects and raise requests for ${orgName}` : `join the ${orgName} team`;
  const until = ddmmyy(expiresAt);
  return sendMail({
    raw: true, to, subject: `${inviterName || 'Tendrils'} invited you to ${orgName} on Tendrils`,
    text: `Hi,\n\n${inviterName || 'A Tendrils admin'} invited you to ${what} as ${roleLabel}.\n\nOpen ${url} and choose "Continue with Google" using this email address (${to}). Invitation valid until ${until}.\n\n— Tendrils Operations`,
    html: wrap(`<h3>You're invited to ${esc(orgName)}</h3><p>${esc(inviterName || 'A Tendrils admin')} invited you to ${esc(what)} as <b>${esc(roleLabel)}</b>.</p>${btn(url, 'Continue with Google')}<p>Sign in with <b>${esc(to)}</b> — the invitation only works for this address and is valid until ${esc(until)}.</p>`),
  });
}

export function sendAccessGrantedEmail({ to, name, orgName, roleLabel }) {
  const url = webBase();
  return sendMail({
    raw: true, to, subject: `You now have access to ${orgName} on Tendrils`,
    text: `Hi ${name || 'there'},\n\nYou have been given ${roleLabel} access to ${orgName}.\nSign in with Google (${to}) at ${url}\n\n— Tendrils Operations`,
    html: wrap(`<h3>Welcome${name ? ', ' + esc(name) : ''}</h3><p>You now have <b>${esc(roleLabel)}</b> access to <b>${esc(orgName)}</b>.</p>${btn(url, 'Open Tendrils')}<p>Sign in with Google using <b>${esc(to)}</b>.</p>`),
  });
}

/** Someone was @mentioned ("pinged") in chat. */
export function sendMentionEmail({ to, name, byName, roomName, snippet, href }) {
  const url = `${webBase()}${href || '/chat'}`;
  return sendMail({
    to, subject: `${byName} mentioned you in ${roomName}`,
    text: `Hi ${name || 'there'},\n\n${byName} mentioned you in ${roomName}:\n"${snippet}"\n\n${url}\n\n— Tendrils Operations`,
    html: wrap(`<p><b>${esc(byName)}</b> mentioned you in <b>${esc(roomName)}</b></p><blockquote style="border-left:3px solid #5746e8;margin:0;padding:6px 12px;color:#444">${esc(snippet)}</blockquote>${btn(url, 'Open chat')}`),
  });
}

/** Generic one-way notification (ticket / project updates for clients and staff). */
export function sendNotificationEmail({ to, name, subject, message, href, cta = 'Open Tendrils' }) {
  const url = `${webBase()}${href || ''}`;
  return sendMail({
    to, subject: `[Tendrils] ${subject}`,
    text: `Hi ${name || 'there'},\n\n${message}\n\nOpen it here: ${url}\n\nYou are receiving this because of activity on a ticket, task or project you are part of.\n— Tendrils Operations`,
    html: wrap(`<h3 style="margin:0 0 8px">${esc(subject)}</h3><p>Hi ${esc(name || 'there')},</p><p>${esc(message).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>')}</p>${btn(url, cta)}<p style="color:#888;font-size:12px">You are receiving this because of activity on a ticket, task or project you are part of.</p>`),
  });
}

export { fireAndLog };

/** Product-review emails: request, new version, decision, reminder. Lists the links and files so the reviewer sees what to open. */
export function sendReviewEmail({ to, name, kind, review, items = [], note, actorName, href }) {
  const url = `${webBase()}${href || '/reviews'}`;
  const who = actorName || 'Someone';
  const lines = {
    request: [`${who} asked you to review: ${review.title}`, `${who} asked you to review this`],
    version: [`New version (v${review.version}) to review: ${review.title}`, `${who} uploaded version ${review.version}. Your earlier decision was reset, so please look again`],
    approved: [`Approved: ${review.title}`, `${who} approved this review`],
    changes: [`Changes requested: ${review.title}`, `${who} asked for changes`],
    reminder: [`Review reminder: ${review.title}`, review.dueDate && new Date(review.dueDate) < new Date() ? 'This review is overdue and still waiting for you' : 'This review is due soon and still waiting for you'],
    nudge: [`Reminder: please review ${review.title}`, `${who} sent a reminder`],
    assigned: [`Review assigned to you: ${review.title}`, `${who} made you the responsible reviewer`],
    routed: [`Review waiting for your team: ${review.title}`, `${who} sent this to your team and it still needs a reviewer`],
  }[kind] || [`Review: ${review.title}`, 'There is an update on this review'];
  const rows = items.slice(0, 12).map((i) => i.kind === 'LINK'
    ? `<li style="margin:3px 0"><a href="${esc(i.url)}">${esc(i.title || i.url)}</a></li>`
    : `<li style="margin:3px 0">${esc(i.title || i.originalName)} <span style="color:#888">(file, open in Tendrils)</span></li>`).join('');
  const more = items.length > 12 ? `<p style="color:#888">…and ${items.length - 12} more.</p>` : '';
  const due = review.dueDate ? `<p style="margin:4px 0;color:#555">Due <b>${esc(ddmmyy(review.dueDate))}</b></p>` : '';
  const quote = note ? `<blockquote style="border-left:3px solid #5746e8;margin:10px 0;padding:6px 12px;color:#444">${esc(note).replace(/\n/g, '<br>')}</blockquote>` : '';
  const desc = review.description && ['request', 'version'].includes(kind) ? `<p style="color:#444">${esc(review.description).replace(/\n/g, '<br>')}</p>` : '';
  const tag = review.key ? `[${review.key}] ` : '';
  const clientLine = review.client?.name ? `<p style="margin:0 0 6px;color:#555">${review.key ? `<b>${esc(review.key)}</b> · ` : ''}Client: <b>${esc(review.client.name)}</b></p>` : (review.key ? `<p style="margin:0 0 6px;color:#555"><b>${esc(review.key)}</b></p>` : '');
  return sendMail({
    to, subject: `${tag}${lines[0]}`,
    text: `${lines[1]}.\n\n${review.key ? review.key + ' · ' : ''}${review.title}${review.client?.name ? `\nClient: ${review.client.name}` : ''}${review.dueDate ? `\nDue ${ddmmyy(review.dueDate)}` : ''}${note ? `\n\n"${note}"` : ''}\n\nOpen: ${url}`,
    html: wrapBase(`${clientLine}<h3 style="margin:0 0 8px">${esc(review.title)}</h3><p>Hi ${esc(name || 'there')},</p><p>${esc(lines[1])}.</p>${desc}${quote}${due}${rows ? `<p style="margin:10px 0 4px"><b>What to look at</b></p><ul style="padding-left:18px;margin:0">${rows}</ul>${more}` : ''}${btn(url, kind === 'approved' || kind === 'changes' ? 'Open review' : 'Review now')}<p style="color:#888;font-size:12px">You are receiving this because of a product review in Tendrils.</p>`),
  });
}
