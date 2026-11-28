import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Plus, Link2, FileText, FileSpreadsheet, Image as ImageIcon, ExternalLink, Download, Eye, Check, MessageSquareWarning, Send, Bell,
  Undo2, RotateCcw, Upload, X, Search, Clock, Users, ChevronDown, ChevronRight, Paperclip, CheckCircle2, CircleDashed, History,
  UserCheck, Share2, Package, Ticket as TicketIcon, MessageSquare, Pencil, SmilePlus, Building2, Mail, Info, Trash2,
} from "lucide-react";
import { api } from "../api";
import { can } from "../lib/rbac";
import { fmtDate, fmtDateTime } from "../lib/dates";
import { fmtSize, uploadErrorText, checkUploadSize } from "../lib/files";
import Avatar from "../components/ui/Avatar";
import EmptyState from "../components/ui/EmptyState";
import Window from "../components/ui/Window";
import "../styles/reviews.css";

const ACCEPT = "image/*,.pdf,.doc,.docx,.xls,.xlsx,.xlsm,.ppt,.pptx,.csv,.txt,.md,.zip,.heic,.fig,.mp4,.mov";
const STATUS = {
  IN_REVIEW: { label: "In review", cls: "in" },
  APPROVED: { label: "Approved", cls: "ok" },
  CHANGES_REQUESTED: { label: "Changes requested", cls: "chg" },
  CANCELLED: { label: "Withdrawn", cls: "off" },
};
const DECISION = { PENDING: { label: "Waiting", cls: "wait", Icon: CircleDashed }, APPROVED: { label: "Approved", cls: "ok", Icon: CheckCircle2 }, CHANGES_REQUESTED: { label: "Changes", cls: "chg", Icon: MessageSquareWarning } };
const err = (e, fb) => e?.response?.data?.error || fb;
const nameOf = (u) => u?.name || u?.email || "Someone";
const isLate = (r) => r.dueDate && ["IN_REVIEW", "CHANGES_REQUESTED"].includes(r.status) && new Date(r.dueDate).toISOString().slice(0, 10) < new Date().toISOString().slice(0, 10);
const fileIcon = (i) => (/sheet|excel|csv/.test(i.mimeType || "") || /\.(xlsx?|xlsm|csv)$/i.test(i.originalName || "") ? FileSpreadsheet : /^image\//.test(i.mimeType || "") ? ImageIcon : FileText);
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };
// Timeline rows written by the system (not typed by a person): shown as quiet lines in the conversation.
const SYS_KINDS = new Set(["SYSTEM", "ROUTED", "ASSIGNED", "REASSIGNED", "CLIENT_SHARED"]);
const HIST_ICON = { APPROVED: CheckCircle2, CHANGES: MessageSquareWarning, VERSION: Upload, COMMENT: MessageSquare, ASSIGNED: UserCheck, REASSIGNED: UserCheck, ROUTED: Send, CLIENT_SHARED: Share2, SYSTEM: History };
const QUICK = ["👍", "✅", "👀", "❤️", "🎉", "🙏", "😂", "❓"]; // same set the server accepts (and chat uses)
/** Add my reaction, or take it back if I already reacted (also used to undo an optimistic update). */
const toggleReaction = (list = [], emoji, uid) => {
  const g = list.find((x) => x.emoji === emoji);
  if (!g) return [...list, { emoji, userIds: [uid] }];
  const ids = g.userIds.includes(uid) ? g.userIds.filter((i) => i !== uid) : [...g.userIds, uid];
  return ids.length ? list.map((x) => (x.emoji === emoji ? { ...x, userIds: ids } : x)) : list.filter((x) => x.emoji !== emoji);
};
const sameList = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const live = (r) => ["IN_REVIEW", "CHANGES_REQUESTED"].includes(r.status);
const ownerOf = (r) => (r.ownerTeams?.length ? r.ownerTeams.map((t) => t.name).join(", ") : r.ownerTeam?.name || (r.teams?.length === 1 ? r.teams[0].name : ""));
const joinNames = (list, max = 3) => (list.length > max ? `${list.slice(0, max).join(", ")} +${list.length - max} more` : list.join(", "));
// Mirrors the server default text of the client message (the API accepts whatever the sender edits it to).
const clientDraft = (r, current) => {
  const links = current.filter((i) => i.kind === "LINK");
  return [`Product review approved: ${r.title} (v${r.version})`, ...(r.products?.length ? [`Products: ${r.products.join(", ")}`] : []), ...(links.length ? ["", "Links:", ...links.map((l) => `${l.title && l.title !== l.url ? l.title + ": " : ""}${l.url}`)] : [])].join("\n");
};

async function openBlob(path, { mimeType, name, download = false } = {}) {
  const tab = !download && /^(image\/|application\/pdf)/.test(mimeType || "") ? window.open("", "_blank") : null;
  try {
    const r = await api.get(path, { responseType: "blob" });
    const url = URL.createObjectURL(r.data);
    if (tab) { tab.location.href = url; } else { const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { tab?.close(); throw e; }
}
const openItemFile = (reviewId, item, o = {}) => openBlob(`/reviews/${reviewId}/items/${item.id}/file`, { mimeType: item.mimeType, name: item.originalName || item.title, ...o });
const openAttFile = (reviewId, commentId, att, o = {}) => openBlob(`/reviews/${reviewId}/comments/${commentId}/attachments/${att.id}/file`, { mimeType: att.mimeType, name: att.originalName || att.title, ...o });
// A pasted screenshot arrives as "image.png": give it a readable, unique name.
const nameShot = (f) => (/^image\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name || "") ? new File([f], `screenshot-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 5)}.${(f.type.split("/")[1] || "png").replace("jpeg", "jpg")}`, { type: f.type }) : f);
const parseLinks = (text) => {
  const t = String(text || "").trim();
  const found = t.split(/[\s,]+/).filter((x) => /^(https?:\/\/|www\.)\S+/i.test(x));
  if (found.length) return found.map((url) => ({ url, title: "" }));
  return /^\S+\.\S+$/.test(t) ? [{ url: t, title: "" }] : [];
};

/* ---------- adding links + files (used by the new-review window and the "add / new version" box) ---------- */
function Collector({ links, setLinks, files, setFiles, fileProducts = [], setFileProducts, notify, compact = false }) {
  const listId = useId();
  const names = [...new Set([...links.map((l) => l.product), ...fileProducts].map((x) => String(x || "").trim()).filter(Boolean))];
  const [draft, setDraft] = useState("");
  const [over, setOver] = useState(false);
  const input = useRef(null);
  const addLinks = (text) => {
    const found = String(text).split(/[\s,]+/).filter((x) => /^(https?:\/\/|www\.)\S+/i.test(x));
    if (!found.length) return false;
    setLinks((cur) => [...cur, ...found.filter((u) => !cur.some((c) => c.url === u)).map((url) => ({ url, title: "" }))]);
    return true;
  };
  const addFiles = (list) => {
    const next = [];
    for (const f of Array.from(list || [])) { const bad = checkUploadSize(f); if (bad) notify?.(bad, "error"); else next.push(nameShot(f)); }
    if (next.length) { setFiles((cur) => [...cur, ...next].slice(0, 12)); setFileProducts?.((cur) => [...cur, ...next.map(() => "")].slice(0, 12)); }
  };
  const commit = (silent = false) => {
    const t = draft.trim();
    if (!t) return;
    if (!addLinks(t)) {
      if (/^\S+\.\S+$/.test(t)) setLinks((c) => (c.some((x) => x.url === t) ? c : [...c, { url: t, title: "" }]));
      else { if (!silent) notify?.("That does not look like a link", "error"); return; }
    }
    setDraft("");
  };
  return (
    <div className={"rv-collect" + (compact ? " compact" : "")} onPaste={(e) => { const fl = e.clipboardData?.files; if (fl?.length && !e.clipboardData.getData("text/plain")) { e.preventDefault(); addFiles(fl); } }}>
      <div className="rv-linkbox">
        <Link2 size={17} />
        <input value={draft} placeholder="Paste a link (Figma, Drive, Sheet, site…) and press Enter" aria-label="Add a link"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } }}
          onPaste={(e) => { const t = e.clipboardData.getData("text"); if (/\s/.test(t.trim()) && addLinks(t)) { e.preventDefault(); } }}
          onBlur={() => commit(true)} />
        <button type="button" className="btn-soft sm" onClick={() => commit()} disabled={!draft.trim()}>Add</button>
      </div>
      <div className={"rv-drop" + (over ? " over" : "")} role="button" tabIndex={0}
        onClick={() => input.current?.click()} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); addFiles(e.dataTransfer.files); }}>
        <Upload size={18} /> <span><b>Drop files here</b>, click to browse, or paste a screenshot (Ctrl+V) · Excel, PDF, decks · up to 15 MB each</span>
        <input ref={input} type="file" multiple hidden accept={ACCEPT} onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
      </div>
      {(links.length > 0 || files.length > 0) && (
        <ul className="rv-queue">
          {links.map((l, i) => (
            <li key={"l" + i}><Link2 size={15} /><input className="rv-q-title" value={l.title} placeholder={hostOf(l.url)} aria-label="Link title" onChange={(e) => setLinks((c) => c.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} /><small>{hostOf(l.url)}</small>
              <input className="rv-q-prod" list={listId} value={l.product || ""} placeholder="Product" maxLength={120} aria-label="Product this link is about" onChange={(e) => setLinks((c) => c.map((x, j) => (j === i ? { ...x, product: e.target.value } : x)))} />
              <button type="button" aria-label="Remove" onClick={() => setLinks((c) => c.filter((_, j) => j !== i))}><X size={15} /></button></li>
          ))}
          {files.map((f, i) => (
            <li key={"f" + i}><Paperclip size={15} /><span className="rv-q-name">{f.name}</span><small>{fmtSize(f.size)}</small>
              {setFileProducts && <input className="rv-q-prod" list={listId} value={fileProducts[i] || ""} placeholder="Product" maxLength={120} aria-label="Product this file is about" onChange={(e) => setFileProducts((c) => c.map((x, j) => (j === i ? e.target.value : x)))} />}
              <button type="button" aria-label="Remove" onClick={() => { setFiles((c) => c.filter((_, j) => j !== i)); setFileProducts?.((c) => c.filter((_, j) => j !== i)); }}><X size={15} /></button></li>
          ))}
        </ul>
      )}
      <datalist id={listId}>{names.map((n) => <option key={n} value={n} />)}</datalist>
    </div>
  );
}

const toForm = (fields, links, files, fileProducts = []) => {
  const fd = new FormData();
  Object.entries(fields).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== "") fd.append(k, typeof v === "string" ? v : JSON.stringify(v)); });
  fd.append("links", JSON.stringify(links.map((l) => ({ url: l.url, title: l.title, product: l.product || "" }))));
  fd.append("fileProducts", JSON.stringify(files.map((_, i) => fileProducts[i] || "")));
  files.forEach((f) => fd.append("files", f));
  return fd;
};

/* ---------- new review ---------- */
function NewReviewWindow({ me, onClose, onCreated, notify }) {
  const [people, setPeople] = useState({ users: [], teams: [], clients: [] });
  const [loaded, setLoaded] = useState(false);
  const [clientId, setClientId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [links, setLinks] = useState([]);
  const [files, setFiles] = useState([]);
  const [fileProducts, setFileProducts] = useState([]);
  const [ownerTeamIds, setOwnerTeamIds] = useState([]);
  const [responsibleId, setResponsibleId] = useState("");
  const [teamIds, setTeamIds] = useState([]); // extra reviewers by team: every member must decide
  const [userIds, setUserIds] = useState([]); // extra individual reviewers
  const [submitterTeamId, setSubmitterTeamId] = useState("");
  const [ticketId, setTicketId] = useState("");
  const [allTickets, setAllTickets] = useState(null);
  const [tab, setTab] = useState("who"); // who | extra | ticket
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => { api.get("/reviews/people").then((r) => setPeople(r.data)).catch(() => notify?.("Could not load clients, teams and people", "error")).finally(() => setLoaded(true)); }, [notify]);
  useEffect(() => { if (tab === "ticket" && allTickets === null) api.get("/tickets").then((r) => setAllTickets((r.data || []).filter((t) => t.organization?.type === "CLIENT" && t.visibility === "CLIENT" && t.status !== "CLOSED"))).catch(() => { setAllTickets([]); notify?.("Could not load client tickets", "error"); }); }, [tab, allTickets, notify]);

  const myId = me?.user?.id;
  const client = people.clients.find((c) => c.id === clientId) || null;
  const toggle = (set, id) => set((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const today = new Date().toISOString().slice(0, 10);
  const myTeams = people.teams.filter((t) => (people.myTeamIds || []).includes(t.id));
  useEffect(() => { if (myTeams.length === 1) setSubmitterTeamId(myTeams[0].id); }, [people]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosenTeams = people.teams.filter((t) => ownerTeamIds.includes(t.id));
  const teamMemberIds = useMemo(() => [...new Set(chosenTeams.flatMap((t) => t.userIds))].filter((id) => id !== myId), [chosenTeams, myId]);
  const candidates = people.users.filter((u) => teamMemberIds.includes(u.id));
  useEffect(() => { if (responsibleId && !teamMemberIds.includes(responsibleId)) setResponsibleId(""); }, [teamMemberIds, responsibleId]);
  const responsible = candidates.find((u) => u.id === responsibleId) || null;
  const teamStaff = candidates.map(nameOf);

  const reviewerSet = useMemo(() => {
    const s = new Set(userIds);
    people.teams.filter((t) => teamIds.includes(t.id)).forEach((t) => t.userIds.forEach((id) => s.add(id)));
    s.delete(myId);
    return s;
  }, [people, teamIds, userIds, myId]);
  const shownUsers = people.users.filter((u) => u.id !== myId && (!q || nameOf(u).toLowerCase().includes(q.toLowerCase())));
  const clientTickets = (allTickets || []).filter((t) => t.organization?.id === clientId);
  useEffect(() => { if (ticketId && !clientTickets.some((t) => t.id === ticketId)) setTicketId(""); }, [clientId]); // eslint-disable-line react-hooks/exhaustive-deps

  const ready = clientId && title.trim() && (links.length || files.length) && (reviewerSet.size > 0 || ownerTeamIds.length);
  const missing = !clientId ? "Choose the client" : !title.trim() ? "Add a title" : !(links.length || files.length) ? "Add a link or a file" : !(reviewerSet.size > 0 || ownerTeamIds.length) ? "Choose a team" : "";

  // Exactly who gets an email: mirrors what the server does.
  const mail = [];
  if (responsible) mail.push({ icon: UserCheck, text: <><b>{nameOf(responsible)}</b> gets an email: assigned as the responsible reviewer.</> });
  else if (ownerTeamIds.length) mail.push({ icon: Users, text: <><b>All {teamMemberIds.length} member{teamMemberIds.length === 1 ? "" : "s"}</b> of {chosenTeams.map((t) => t.name).join(", ")} get an email, because nobody is assigned. {teamStaff.length > 0 && <small>({joinNames(teamStaff)})</small>}</> });
  if (reviewerSet.size) mail.push({ icon: Mail, text: <><b>{reviewerSet.size} extra reviewer{reviewerSet.size > 1 ? "s" : ""}</b> get a review request email.</> });

  const submit = async (e) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    try {
      const { data } = await api.post("/reviews", toForm({ title: title.trim(), description: description.trim(), dueDate, organizationId: clientId, teamIds, reviewerIds: userIds, ownerTeamIds, responsibleId, submitterTeamId, ticketId }, links, files, fileProducts));
      notify?.(`Review ${data.key || ""} created. Emails sent.`.replace("  ", " "));
      onCreated(data);
    } catch (x) { notify?.(files[0] && !x.response?.data?.error ? uploadErrorText(x, files[0]) : err(x, "Could not send the review"), "error"); } finally { setBusy(false); }
  };

  return (
    <Window label="New review" onClose={onClose} head={<div><h2 className="rv-win-title">New review</h2><small>{client ? <>Number: <b>{(client.slug || "").replace(/[^a-z0-9]/gi, "").slice(0, 3).toUpperCase() || "GEN"}-R-0001</b> style, assigned when you create it</> : "Pick the client first. The review gets its own number, like a ticket."}</small></div>}>
      <form className="rv-new fit" onSubmit={submit}>
        <div className="rv-new-cols">
          <div className="rv-new-col">
            <label className="rv-field"><span><b className="rv-n">1</b> Client</span>
              <select className="rv-select-lg" value={clientId} onChange={(e) => setClientId(e.target.value)} aria-label="Client" required>
                <option value="">{loaded ? (people.clients.length ? "Choose a client…" : "No active clients yet") : "Loading clients…"}</option>
                {people.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></label>
            <div className="rv-row2">
              <label className="rv-field"><span><b className="rv-n">2</b> Title</span>
                <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Q4 catalog pricing sheet" maxLength={160} required /></label>
              <label className="rv-field"><span>Due date <i>(optional)</i></span>
                <input type="date" min={today} value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></label>
            </div>
            <label className="rv-field"><span>Note <i>(optional)</i></span>
              <textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What to focus on, what is already decided…" maxLength={4000} /></label>
            <div className="rv-field grow"><span>Links and files</span><Collector links={links} setLinks={setLinks} files={files} setFiles={setFiles} fileProducts={fileProducts} setFileProducts={setFileProducts} notify={notify} compact /></div>
          </div>

          <div className="rv-new-col side">
            <div className="rv-pane-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={tab === "who"} className={tab === "who" ? "on" : ""} onClick={() => setTab("who")}><b className="rv-n">3</b> Who handles it {ownerTeamIds.length > 0 && <i>{ownerTeamIds.length}</i>}</button>
              <button type="button" role="tab" aria-selected={tab === "extra"} className={tab === "extra" ? "on" : ""} onClick={() => setTab("extra")}>Extra reviewers {reviewerSet.size > 0 && <i>{reviewerSet.size}</i>}</button>
              <button type="button" role="tab" aria-selected={tab === "ticket"} className={tab === "ticket" ? "on" : ""} onClick={() => setTab("ticket")}>Client ticket {ticketId && <i>1</i>}</button>
            </div>
            <div className="rv-tabbody">
              {tab === "who" && (<>
                <div className="rv-field"><span>Teams <i>pick one or more</i></span>
                  <div className="rv-chips">
                    {people.teams.map((t) => (
                      <button type="button" key={t.id} aria-pressed={ownerTeamIds.includes(t.id)} className={"rv-chip" + (ownerTeamIds.includes(t.id) ? " on" : "")} onClick={() => toggle(setOwnerTeamIds, t.id)}>
                        {ownerTeamIds.includes(t.id) ? <Check size={14} /> : <Users size={14} />} {t.name} <small>{t.userIds.filter((id) => id !== myId).length}</small>
                      </button>
                    ))}
                    {loaded && !people.teams.length && <small className="muted">No teams yet.</small>}
                  </div></div>
                <label className="rv-field"><span>Responsible person <i>(optional)</i></span>
                  <select value={responsibleId} onChange={(e) => setResponsibleId(e.target.value)} disabled={!ownerTeamIds.length} aria-label="Responsible reviewer">
                    <option value="">{ownerTeamIds.length ? "Nobody yet: the whole team is told" : "Choose a team first"}</option>
                    {candidates.map((u) => <option key={u.id} value={u.id}>{nameOf(u)}</option>)}
                  </select></label>
                {myTeams.length > 1 && (
                  <label className="rv-field"><span>Submitting for your team</span>
                    <select value={submitterTeamId} onChange={(e) => setSubmitterTeamId(e.target.value)} aria-label="Your team"><option value="">Choose…</option>{myTeams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
                )}
              </>)}
              {tab === "extra" && (
                <div className="rv-field grow"><span>Extra reviewers <i>everyone picked must decide</i></span>
                  <div className="rv-chips">
                    {people.teams.map((t) => (
                      <button type="button" key={t.id} aria-pressed={teamIds.includes(t.id)} className={"rv-chip" + (teamIds.includes(t.id) ? " on" : "")} onClick={() => toggle(setTeamIds, t.id)}><Users size={14} /> {t.name} <small>{t.userIds.filter((id) => id !== myId).length}</small></button>
                    ))}
                  </div>
                  <div className="rv-people grow">
                    <div className="rv-search"><Search size={15} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people" aria-label="Search people" /></div>
                    <div className="rv-people-list">
                      {shownUsers.map((u) => {
                        const viaTeam = people.teams.some((t) => teamIds.includes(t.id) && t.userIds.includes(u.id));
                        const on = userIds.includes(u.id) || viaTeam;
                        return (
                          <label key={u.id} className={"rv-person" + (on ? " on" : "")}>
                            <input type="checkbox" checked={on} disabled={viaTeam} onChange={() => toggle(setUserIds, u.id)} />
                            <Avatar name={nameOf(u)} /><span className="rv-pname">{nameOf(u)}</span>{viaTeam && <small>via team</small>}
                          </label>
                        );
                      })}
                      {!shownUsers.length && <small className="muted pad">No one matches.</small>}
                    </div>
                  </div>
                </div>
              )}
              {tab === "ticket" && (
                <div className="rv-field"><span>Link a client ticket <i>(optional)</i></span>
                  <select value={ticketId} onChange={(e) => setTicketId(e.target.value)} aria-label="Client ticket" disabled={!clientId || allTickets === null}>
                    <option value="">{!clientId ? "Choose the client first" : allTickets === null ? "Loading tickets…" : clientTickets.length ? "No client ticket" : "This client has no open tickets"}</option>
                    {clientTickets.map((t) => <option key={t.id} value={t.id}>{t.key} · {t.title}</option>)}
                  </select>
                  <small className="muted">After every reviewer approves you can share it on that ticket. The client is never added to the review.</small></div>
              )}
            </div>
            <div className={"rv-mail" + (mail.length ? "" : " empty")} role="status">
              <Mail size={16} />
              <div>{mail.length ? mail.map((m, i) => <p key={i}><m.icon size={13} /> <span>{m.text}</span></p>) : <p className="muted">Choose a team to see who gets the email.</p>}</div>
            </div>
          </div>
        </div>

        <footer className="rv-new-foot">
          <small>{missing ? <><Info size={13} /> {missing}</> : "Ready to send."}</small>
          <div><button type="button" className="secondary" onClick={onClose}>Cancel</button><button className="primary" disabled={!ready || busy}><Send size={16} /> {busy ? "Sending…" : "Create review"}</button></div>
        </footer>
      </form>
    </Window>
  );
}

/* ---------- one review ---------- */
function ItemCard({ reviewId, item, notify, canEdit = false, onEdit, onRemove }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(item.title);
  const [url, setUrl] = useState(item.url || "");
  const [product, setProduct] = useState(item.productName || "");
  const [saving, setSaving] = useState(false);
  const run = (opts) => openItemFile(reviewId, item, opts).catch((e) => notify?.(err(e, "Could not open the file"), "error"));
  const startEdit = () => { setTitle(item.title); setUrl(item.url || ""); setProduct(item.productName || ""); setEditing(true); };
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    const ok = await onEdit(item, { title: title.trim(), ...(item.kind === "LINK" ? { url: url.trim() } : {}), product: product.trim() });
    setSaving(false);
    if (ok) setEditing(false);
  };
  const tools = canEdit && (
    <span className="rv-item-tools">
      <button type="button" className="rv-icon-btn" aria-label={`Edit ${item.title}`} title="Edit" onClick={startEdit}><Pencil size={14} /></button>
      <button type="button" className="rv-icon-btn danger" aria-label={`Remove ${item.title}`} title="Remove" onClick={() => onRemove(item)}><Trash2 size={14} /></button>
    </span>
  );
  if (editing) {
    return (
      <form className="rv-item rv-item-edit" onSubmit={save}>
        <label><span>Name</span><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required autoFocus /></label>
        {item.kind === "LINK" && <label><span>Link</span><input value={url} onChange={(e) => setUrl(e.target.value)} required /></label>}
        <label><span>Product <i>(optional)</i></span><input value={product} onChange={(e) => setProduct(e.target.value)} maxLength={120} /></label>
        <div className="rv-add-foot"><button type="button" className="secondary sm" onClick={() => setEditing(false)}>Cancel</button><button className="primary sm" disabled={saving || !title.trim() || (item.kind === "LINK" && !url.trim())}>{saving ? "Saving…" : "Save"}</button></div>
      </form>
    );
  }
  if (item.kind === "LINK") {
    return (
      <div className="rv-item link">
        <a className="rv-item-link" href={item.url} target="_blank" rel="noopener noreferrer">
          <span className="rv-ico"><Link2 size={18} /></span>
          <span className="rv-item-main"><b>{item.title}</b><small>{hostOf(item.url)}</small></span>
          <span className="rv-tag">Link</span>
          <ExternalLink size={16} className="rv-go" />
        </a>
        {tools}
      </div>
    );
  }
  const Icon = fileIcon(item);
  const previewable = /^(image\/|application\/pdf)/.test(item.mimeType || "");
  return (
    <div className="rv-item file">
      <span className={"rv-ico file " + (Icon === FileSpreadsheet ? "sheet" : Icon === ImageIcon ? "img" : "doc")}><Icon size={18} /></span>
      <span className="rv-item-main"><b>{item.title}</b><small>{fmtSize(item.size)}</small></span>
      <span className="rv-tag">{/\.([a-z0-9]{1,5})$/i.exec(item.originalName || "")?.[1]?.toUpperCase() || "FILE"}</span>
      <span className="rv-item-actions">
        {previewable && <button type="button" className="btn-soft sm" onClick={() => run({})}><Eye size={14} /> Open</button>}
        <button type="button" className="btn-soft sm" onClick={() => run({ download: true })}><Download size={14} /> Download</button>
        {tools}
      </span>
    </div>
  );
}

/* ---------- conversation: attach screenshots, files, Excel and links to a message ---------- */
function Composer({ value, setValue, onSend, busy, notify, placeholder, rows = 2, autoFocus = false, onCancel, reply = false }) {
  const [files, setFiles] = useState([]);
  const [links, setLinks] = useState([]);
  const [linkOpen, setLinkOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [over, setOver] = useState(false);
  const input = useRef(null);
  const previews = useMemo(() => files.map((f) => (/^image\//.test(f.type) ? URL.createObjectURL(f) : null)), [files]);
  useEffect(() => () => previews.forEach((u) => u && URL.revokeObjectURL(u)), [previews]);
  const addFiles = (list) => {
    const next = [];
    for (const f of Array.from(list || [])) { const bad = checkUploadSize(f); if (bad) notify?.(bad, "error"); else next.push(nameShot(f)); }
    if (next.length) setFiles((cur) => [...cur, ...next].slice(0, 12));
  };
  const mergeLinks = (cur, add) => [...cur, ...add.filter((l) => !cur.some((c) => c.url === l.url))].slice(0, 20);
  const commitLink = () => {
    const t = draft.trim();
    if (!t) return links;
    const found = parseLinks(t);
    if (!found.length) { notify?.("That does not look like a link", "error"); return null; }
    const next = mergeLinks(links, found);
    setLinks(next); setDraft("");
    return next;
  };
  const empty = !value.trim() && !files.length && !links.length && !draft.trim();
  const submit = async (e) => {
    e?.preventDefault();
    if (busy || empty) return;
    const finalLinks = commitLink();
    if (finalLinks === null) return;
    const ok = await onSend(value.trim(), finalLinks, files);
    if (ok) { setValue(""); setFiles([]); setLinks([]); setDraft(""); setLinkOpen(false); }
  };
  return (
    <form className={"rv-comment rv-composer" + (reply ? " reply" : "") + (over ? " over" : "")} onSubmit={submit}
      onDragOver={(e) => { if (e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); setOver(true); } }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); setOver(false); addFiles(e.dataTransfer.files); } }}>
      {(files.length > 0 || links.length > 0) && (
        <ul className="rv-pending">
          {files.map((f, i) => (
            <li key={"f" + i} className={previews[i] ? "img" : ""}>
              {previews[i] ? <img src={previews[i]} alt="" /> : <Paperclip size={15} />}
              <span className="rv-pend-name" title={f.name}>{f.name}</span><small>{fmtSize(f.size)}</small>
              <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((c) => c.filter((_, j) => j !== i))}><X size={14} /></button>
            </li>
          ))}
          {links.map((l, i) => (
            <li key={"l" + i}><Link2 size={15} /><span className="rv-pend-name" title={l.url}>{hostOf(l.url)}</span>
              <button type="button" aria-label={`Remove ${l.url}`} onClick={() => setLinks((c) => c.filter((_, j) => j !== i))}><X size={14} /></button></li>
          ))}
        </ul>
      )}
      {linkOpen && (
        <div className="rv-pend-link">
          <Link2 size={15} />
          <input autoFocus value={draft} placeholder="Paste a link and press Enter" aria-label="Add a link to this message" onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitLink(); } }} />
          <button type="button" className="btn-soft sm" onClick={commitLink} disabled={!draft.trim()}>Add</button>
        </div>
      )}
      <div className="rv-comp-row">
        <textarea rows={rows} autoFocus={autoFocus} value={value} onChange={(e) => setValue(e.target.value)} placeholder={placeholder} maxLength={4000} aria-label={reply ? "Reply" : "Comment"}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(e); } }}
          onPaste={(e) => { const fl = e.clipboardData?.files; if (fl?.length && !e.clipboardData.getData("text/plain")) { e.preventDefault(); addFiles(fl); } }} />
        <div className="rv-comp-tools">
          <button type="button" className="rv-tool" onClick={() => input.current?.click()} aria-label="Attach files, screenshots or Excel" title="Attach files, screenshots, Excel"><Paperclip size={17} /></button>
          <button type="button" className={"rv-tool" + (linkOpen ? " on" : "")} onClick={() => setLinkOpen((v) => !v)} aria-label="Add a link" aria-pressed={linkOpen} title="Add a link"><Link2 size={17} /></button>
          {onCancel && <button type="button" className="secondary sm" onClick={onCancel}>Cancel</button>}
          <button className="primary" disabled={busy || empty} aria-label={reply ? "Send reply" : "Send comment"}><Send size={16} /></button>
        </div>
      </div>
      <input ref={input} type="file" multiple hidden accept={ACCEPT} onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
      {over && <div className="rv-comp-drop"><Upload size={18} /> Drop to attach</div>}
    </form>
  );
}

function AttachThumb({ reviewId, commentId, a, notify }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let url; let dead = false;
    api.get(`/reviews/${reviewId}/comments/${commentId}/attachments/${a.id}/file`, { responseType: "blob" }).then((r) => { if (!dead) { url = URL.createObjectURL(r.data); setSrc(url); } }).catch(() => {});
    return () => { dead = true; if (url) URL.revokeObjectURL(url); };
  }, [reviewId, commentId, a.id]);
  return (
    <button type="button" className="rv-att-img" title={a.title} aria-label={`Open ${a.title}`} onClick={() => openAttFile(reviewId, commentId, a).catch((e) => notify?.(err(e, "Could not open the file"), "error"))}>
      {src ? <img src={src} alt={a.title} /> : <span className="rv-att-load"><ImageIcon size={20} /></span>}
    </button>
  );
}

function AttachmentList({ reviewId, commentId, list, notify }) {
  const imgs = list.filter((a) => a.kind === "FILE" && /^image\//.test(a.mimeType || ""));
  const rest = list.filter((a) => !imgs.includes(a));
  const run = (a, o) => openAttFile(reviewId, commentId, a, o).catch((e) => notify?.(err(e, "Could not open the file"), "error"));
  return (
    <div className="rv-atts">
      {imgs.length > 0 && <div className="rv-att-imgs">{imgs.map((a) => <AttachThumb key={a.id} reviewId={reviewId} commentId={commentId} a={a} notify={notify} />)}</div>}
      {rest.length > 0 && (
        <ul className="rv-att-list">
          {rest.map((a) => {
            if (a.kind === "LINK") return <li key={a.id}><a className="rv-att" href={a.url} target="_blank" rel="noopener noreferrer"><span className="rv-ico"><Link2 size={15} /></span><span className="rv-att-main"><b>{a.title}</b><small>{hostOf(a.url)}</small></span><ExternalLink size={14} className="rv-go" /></a></li>;
            const Icon = fileIcon(a);
            const previewable = /^(image\/|application\/pdf)/.test(a.mimeType || "");
            return (
              <li key={a.id}><span className="rv-att">
                <span className={"rv-ico file " + (Icon === FileSpreadsheet ? "sheet" : "doc")}><Icon size={15} /></span>
                <span className="rv-att-main"><b>{a.title}</b><small>{fmtSize(a.size)}</small></span>
                {previewable && <button type="button" className="rv-icon-btn" aria-label={`Open ${a.title}`} title="Open" onClick={() => run(a, {})}><Eye size={15} /></button>}
                <button type="button" className="rv-icon-btn" aria-label={`Download ${a.title}`} title="Download" onClick={() => run(a, { download: true })}><Download size={15} /></button>
              </span></li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* One comment in a Reddit-style thread: avatar + clickable thread line (collapse), reply, edit (author only), nested replies. */
function CommentNode({ c, kids, depth, ctx }) {
  const { me, busy, locked, send, save, react, nameFor, reviewId, notify } = ctx;
  const [collapsed, setCollapsed] = useState(false);
  const [picker, setPicker] = useState(false);
  const pickRef = useRef(null);
  useEffect(() => {
    if (!picker) return undefined;
    const away = (e) => { if (!pickRef.current?.contains(e.target)) setPicker(false); };
    const esc = (e) => e.key === "Escape" && setPicker(false);
    document.addEventListener("mousedown", away); document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [picker]);
  const myId = me?.user?.id;
  const reacts = c.reactions || [];
  const [mode, setMode] = useState(null); // null | reply | edit
  const [text, setText] = useState("");
  const mine = c.author.id === me?.user?.id;
  const sys = SYS_KINDS.has(c.kind);
  const replies = kids.get(c.id) || [];
  const count = (n) => 1 + (kids.get(n.id) || []).reduce((s, k) => s + count(k), 0) - 1;
  const total = replies.reduce((s, k) => s + 1 + count(k), 0);
  const open = (m) => { setMode(m); setText(m === "edit" ? c.body : ""); };
  const submit = async (e) => { e.preventDefault(); const body = text.trim(); if (!body) return; const ok = await (mode === "edit" ? save(c.id, body) : send(c.id, body)); if (ok) { setMode(null); setText(""); } };
  if (sys) return <li className={"rv-node k-" + c.kind.toLowerCase()}><div className="rv-node-main"><p className="rv-log-sys"><time>{fmtDateTime(c.createdAt)}</time> · {c.body}</p></div></li>;
  return (
    <li className={"rv-node k-" + c.kind.toLowerCase() + (collapsed ? " collapsed" : "") + (mine ? " mine" : "")}>
      <div className="rv-node-rail"><Avatar name={nameOf(c.author)} />{!collapsed && <button type="button" className="rv-thread-line" aria-label="Collapse thread" title="Collapse thread" onClick={() => setCollapsed(true)} />}</div>
      <div className="rv-node-main">
        <p className="rv-log-head"><b>{mine ? "You" : nameOf(c.author)}</b>
          {c.kind === "APPROVED" && <span className="rv-dec ok"><CheckCircle2 size={13} /> approved</span>}
          {c.kind === "CHANGES" && <span className="rv-dec chg"><MessageSquareWarning size={13} /> asked for changes</span>}
          {c.kind === "VERSION" && <span className="rv-v">v{c.version}</span>}
          <time>{fmtDateTime(c.createdAt)}</time>{c.editedAt && <em className="rv-edited" title={"Edited " + fmtDateTime(c.editedAt)}>edited</em>}
          {collapsed && <button type="button" className="rv-expand" onClick={() => setCollapsed(false)}>[+] {total ? `${total} repl${total === 1 ? "y" : "ies"}` : "expand"}</button>}</p>
        {!collapsed && (<>
          {mode === "edit"
            ? null
            : c.body && <p className="rv-log-body">{c.body}</p>}
          {mode !== "edit" && c.attachments?.length > 0 && <AttachmentList reviewId={reviewId} commentId={c.id} list={c.attachments} notify={notify} />}
          {reacts.length > 0 && (
            <div className="rv-reacts">
              {reacts.map((g) => { const on = g.userIds.includes(myId); const who = g.userIds.map((u) => (u === myId ? "You" : nameFor(u))).join(", "); return (
                <button type="button" key={g.emoji} disabled={locked} className={"rv-react" + (on ? " mine" : "")} onClick={() => react(c.id, g.emoji)} title={who} aria-pressed={on} aria-label={`${g.emoji} ${g.userIds.length}: ${who}`}><span>{g.emoji}</span><i>{g.userIds.length}</i></button>); })}
              {!locked && <button type="button" className="rv-react add" onMouseDown={(e) => e.stopPropagation()} onClick={() => setPicker((v) => !v)} aria-label="Add reaction"><SmilePlus size={14} /></button>}
            </div>
          )}
          {mode === "reply" ? (
            <Composer reply autoFocus value={text} setValue={setText} busy={busy} notify={notify} placeholder={`Reply to ${mine ? "yourself" : nameOf(c.author)}…`} onCancel={() => setMode(null)}
              onSend={(body, l, f) => send(c.id, body, l, f).then((ok) => { if (ok) setMode(null); return ok; })} />
          ) : mode ? (
            <form className="rv-reply-form" onSubmit={submit}>
              <textarea autoFocus rows={2} value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} placeholder={mode === "edit" ? "Edit your comment" : `Reply to ${mine ? "yourself" : nameOf(c.author)}…`} aria-label={mode === "edit" ? "Edit comment" : "Reply"} />
              <div className="rv-reply-foot"><button type="button" className="secondary sm" onClick={() => setMode(null)}>Cancel</button><button className="primary sm" disabled={busy || !text.trim() || (mode === "edit" && text.trim() === c.body)}>{mode === "edit" ? "Save" : "Reply"}</button></div>
            </form>
          ) : (
            <div className="rv-node-actions">
              {!locked && <span className="rv-pick-wrap" ref={pickRef}>
                <button type="button" onClick={() => setPicker((v) => !v)} aria-haspopup="true" aria-expanded={picker}><SmilePlus size={13} /> React</button>
                {picker && <div className="rv-picker" role="menu">{QUICK.map((e) => <button type="button" role="menuitem" key={e} className={reacts.find((g) => g.emoji === e)?.userIds.includes(myId) ? "on" : ""} aria-label={`React ${e}`} onClick={() => { react(c.id, e); setPicker(false); }}>{e}</button>)}</div>}
              </span>}
              {!locked && <button type="button" onClick={() => open("reply")}><MessageSquare size={13} /> Reply</button>}
              {!locked && mine && c.kind === "COMMENT" && <button type="button" onClick={() => open("edit")}><Pencil size={13} /> Edit</button>}
              {replies.length > 0 && <button type="button" onClick={() => setCollapsed(true)}>Hide {total} repl{total === 1 ? "y" : "ies"}</button>}
            </div>
          )}
          {replies.length > 0 && <ul className={"rv-replies" + (depth >= 5 ? " flat" : "")}>{replies.map((k) => <CommentNode key={k.id} c={k} kids={kids} depth={depth + 1} ctx={ctx} />)}</ul>}
        </>)}
      </div>
    </li>
  );
}

/* Items of one version, grouped by product when any item names one (otherwise the same flat list as before). */
function ItemGroups({ reviewId, items, notify, edit }) {
  const named = [...new Set(items.filter((i) => i.productName).map((i) => i.productName))];
  const flat = (list) => <div className="rv-items">{list.map((i) => <ItemCard key={i.id} reviewId={reviewId} item={i} notify={notify} {...(edit || {})} />)}</div>;
  if (!named.length) return flat(items);
  const groups = [...named.map((n) => [n, items.filter((i) => i.productName === n)]), ...(items.some((i) => !i.productName) ? [["Other items", items.filter((i) => !i.productName)]] : [])];
  return <div className="rv-groups">{groups.map(([n, list]) => <div key={n} className="rv-group"><h4><Package size={14} /> {n} <small>{list.length} item{list.length === 1 ? "" : "s"}</small></h4>{flat(list)}</div>)}</div>;
}

function ReviewDetail({ id, me, notify, onChanged }) {
  const [r, setR] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [comment, setComment] = useState("");
  const [showOld, setShowOld] = useState(false);
  const [adding, setAdding] = useState(false);
  const [links, setLinks] = useState([]);
  const [files, setFiles] = useState([]);
  const [asVersion, setAsVersion] = useState(true);
  const [versionNote, setVersionNote] = useState("");
  const [fileProducts, setFileProducts] = useState([]);
  const [view, setView] = useState("items"); // items | chat | history
  const [people, setPeople] = useState(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [teamSel, setTeamSel] = useState([]);
  const [respSel, setRespSel] = useState("");
  const [tickets, setTickets] = useState(null);
  const [ticketOpen, setTicketOpen] = useState(false);
  const [ticketSel, setTicketSel] = useState("");
  const [shareOpen, setShareOpen] = useState(false);
  const [shareText, setShareText] = useState("");
  const logRef = useRef(null);
  const isAdminUser = can(me, "admin.view");

  const load = useCallback(() => api.get(`/reviews/${id}`).then((x) => { setR(x.data); return x.data; }).catch((e) => { notify?.(err(e, "Could not open this review"), "error"); setR(null); }), [id, notify]);
  useEffect(() => { setR(null); setNote(""); setComment(""); setAdding(false); setLinks([]); setFiles([]); setFileProducts([]); setAssignOpen(false); setShareOpen(false); setTicketOpen(false); setView("items"); load(); }, [load]);
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [r?.comments?.length]);

  const act = async (fn, okMsg) => {
    if (busy) return;
    setBusy(true);
    try { const res = await fn(); if (res?.data?.id) setR(res.data); if (okMsg) notify?.(okMsg); onChanged?.(); return true; }
    catch (e) { notify?.(err(e, "That did not work"), "error"); return false; } finally { setBusy(false); }
  };
  if (!r) return <div className="rv-detail rv-empty"><small>Loading…</small></div>;

  const st = STATUS[r.status];
  const open = ["IN_REVIEW", "CHANGES_REQUESTED"].includes(r.status);
  const current = r.items.filter((i) => i.version === r.version);
  const older = r.items.filter((i) => i.version < r.version);
  const olderVersions = [...new Set(older.map((i) => i.version))].sort((a, b) => b - a);
  const canReview = r.isReviewer && r.status !== "CANCELLED";
  const pending = r.counts.pending;
  const canEditItems = (r.isRequester || isAdminUser) && r.status !== "CANCELLED";
  const editApi = { canEdit: canEditItems, onEdit: (item, patch) => act(() => api.patch(`/reviews/${r.id}/items/${item.id}`, patch), "Updated"), onRemove: (item) => window.confirm(`Remove "${item.title}" from this review?`) && act(() => api.delete(`/reviews/${r.id}/items/${item.id}`), "Removed") };
  const openAdd = (asNew) => { if (adding && asVersion === asNew) setAdding(false); else { setAsVersion(asNew); setAdding(true); } };

  const decide = (decision) => act(() => api.post(`/reviews/${r.id}/decision`, { decision, note }), decision === "APPROVED" ? "Approved" : "Changes sent to the requester").then((ok) => ok && setNote(""));
  const kids = new Map(); const tops = [];
  const ids = new Set(r.comments.map((c) => c.id));
  r.comments.forEach((c) => { if (c.parentId && ids.has(c.parentId)) kids.set(c.parentId, [...(kids.get(c.parentId) || []), c]); else tops.push(c); });
  const nameMap = new Map([[r.requester?.id, nameOf(r.requester)], ...r.reviewers.map((x) => [x.userId, nameOf(x.user)]), ...r.comments.map((c) => [c.author.id, nameOf(c.author)])]);
  const react = async (cid, emoji) => {
    const uid = me?.user?.id; if (!uid) return;
    const apply = (fn) => setR((cur) => (cur ? { ...cur, comments: cur.comments.map((c) => (c.id === cid ? { ...c, reactions: fn(c.reactions || []) } : c)) } : cur));
    apply((l) => toggleReaction(l, emoji, uid)); // instant, then confirmed (or undone) by the server
    try { const { data } = await api.put(`/reviews/${r.id}/comments/${cid}/reaction`, { emoji }); apply(() => data.reactions); }
    catch (e) { apply((l) => toggleReaction(l, emoji, uid)); notify?.(err(e, "Could not save your reaction"), "error"); }
  };
  const threadCtx = { me, busy, react, nameFor: (u) => nameMap.get(u) || "Someone", locked: r.status === "CANCELLED", reviewId: r.id, notify, send: (parentId, body, links = [], files = []) => act(() => api.post(`/reviews/${r.id}/comments`, links.length || files.length ? toForm({ body, parentId }, links, files) : { body, parentId })), save: (cid, body) => act(() => api.patch(`/reviews/${r.id}/comments/${cid}`, { body }), "Comment updated") };
  const addItems = () => act(() => api.post(`/reviews/${r.id}/items`, toForm({ newVersion: String(asVersion), note: versionNote.trim() }, links, files, fileProducts)), asVersion ? "New version sent. Reviewers were notified." : "Added").then((ok) => { if (ok) { setAdding(false); setLinks([]); setFiles([]); setFileProducts([]); setVersionNote(""); } });
  const loadPeople = () => { if (!people) api.get("/reviews/people").then((x) => setPeople(x.data)).catch(() => notify?.("Could not load teams and people", "error")); };
  const openAssign = () => { loadPeople(); setTeamSel(r.ownerTeamIds || []); setRespSel(r.responsibleId || ""); setAssignOpen((v) => !v); };
  const saveAssign = () => act(() => api.post(`/reviews/${r.id}/assign`, { ownerTeamIds: teamSel, responsibleId: respSel || null }), "Assignment saved").then((ok) => ok && setAssignOpen(false));
  const takeIt = () => act(() => api.post(`/reviews/${r.id}/assign`, { responsibleId: me?.user?.id }), "You are now the responsible reviewer");
  const openTicket = () => { setTicketOpen((v) => !v); setTicketSel(r.ticketId || ""); if (tickets === null) api.get("/tickets").then((x) => setTickets((x.data || []).filter((t) => t.organization?.type === "CLIENT" && t.visibility === "CLIENT" && t.status !== "CLOSED" && (!r.organizationId || t.organization?.id === r.organizationId)))).catch(() => { setTickets([]); notify?.("Could not load client tickets", "error"); }); };
  const saveTicket = () => act(() => api.post(`/reviews/${r.id}/ticket`, { ticketId: ticketSel || null }), ticketSel ? "Client ticket linked" : "Client ticket unlinked").then((ok) => ok && setTicketOpen(false));
  const openShare = () => { setShareText(clientDraft(r, current)); setShareOpen((v) => !v); };
  const sendShare = () => act(() => api.post(`/reviews/${r.id}/share-client`, { body: shareText.trim() }), "Shared with the client on the ticket").then((ok) => ok && setShareOpen(false));

  return (
    <div className="rv-detail dash">
      <header className="rv-d-head">
        <div className="rv-d-title">
          <div className="rv-keyline">{r.key && <span className="rv-key" title="Review number">{r.key}</span>}{r.client && <span className="rv-cchip"><Building2 size={13} /> {r.client.name}</span>}</div>
          <h2>{r.title}</h2>
          <div className="rv-meta">
            <span className={"rv-status " + st.cls}>{st.label}</span>
            <span className="rv-v">v{r.version}</span>
            <span><Avatar name={nameOf(r.requester)} /> {r.isRequester ? "You" : nameOf(r.requester)} asked · {fmtDate(r.createdAt)}</span>
            {r.products?.length > 0 && <span title={r.products.join(", ")}><Package size={13} /> {r.products.length} product{r.products.length > 1 ? "s" : ""}</span>}
            {r.dueDate && <span className={"rv-due" + (isLate(r) ? " late" : "")}><Clock size={13} /> Due {fmtDate(r.dueDate)}{isLate(r) ? " · overdue" : ""}</span>}
          </div>
        </div>
        {r.isRequester && (
          <div className="rv-d-actions">
            {open && pending > 0 && <button className="btn-soft sm" disabled={busy} onClick={() => act(() => api.post(`/reviews/${r.id}/remind`).then(() => load()), `Reminder sent to ${pending} ${pending > 1 ? "people" : "person"}`)}><Bell size={14} /> Remind {pending}</button>}
            {r.status === "CANCELLED"
              ? <button className="btn-soft sm" disabled={busy} onClick={() => act(() => api.post(`/reviews/${r.id}/reopen`), "Reopened")}><RotateCcw size={14} /> Reopen</button>
              : <button className="btn-soft sm danger" disabled={busy} onClick={() => window.confirm("Withdraw this review? Reviewers will no longer be asked to decide.") && act(() => api.post(`/reviews/${r.id}/withdraw`), "Withdrawn")}><Undo2 size={14} /> Withdraw</button>}
          </div>
        )}
      </header>

      <div className="rv-dash">
        <div className="rv-dash-main">
        <div className="rv-pane-tabs" role="tablist">
          <button role="tab" aria-selected={view === "items"} className={view === "items" ? "on" : ""} onClick={() => setView("items")}><Paperclip size={14} /> Files &amp; links <i>{current.length}</i></button>
          <button role="tab" aria-selected={view === "chat"} className={view === "chat" ? "on" : ""} onClick={() => setView("chat")}><MessageSquare size={14} /> Conversation <i>{r.comments.filter((c) => !SYS_KINDS.has(c.kind)).length}</i></button>
          <button role="tab" aria-selected={view === "history"} className={view === "history" ? "on" : ""} onClick={() => setView("history")}><History size={14} /> History</button>
        </div>
          <div className={"rv-tabpane" + (view === "chat" ? " chat" : "")}>
            {view === "items" ? (
      <section className="rv-sec flat">
        <div className="rv-sec-head"><h3>What to review <small>version {r.version}</small></h3>
          {r.isRequester && r.status !== "CANCELLED" && <span className="rv-head-btns"><button type="button" className="btn-soft sm" onClick={() => openAdd(false)}><Plus size={14} /> Add more</button><button type="button" className="btn-soft sm" onClick={() => openAdd(true)}><Upload size={14} /> New version</button></span>}</div>
        <ItemGroups reviewId={r.id} items={current} notify={notify} edit={editApi} />{!current.length && <div className="rv-none"><Paperclip size={18} /> Nothing attached to this version.</div>}
        {adding && (
          <div className="rv-add">
            <Collector links={links} setLinks={setLinks} files={files} setFiles={setFiles} fileProducts={fileProducts} setFileProducts={setFileProducts} notify={notify} compact />
            <label className="rv-check"><input type="checkbox" checked={asVersion} onChange={(e) => setAsVersion(e.target.checked)} /> <span><b>This is a new version</b> · resets every reviewer's decision and notifies them</span></label>
            {asVersion && <input className="rv-vnote" value={versionNote} onChange={(e) => setVersionNote(e.target.value)} placeholder="What changed? (shown to reviewers)" maxLength={1000} />}
            <div className="rv-add-foot"><button className="secondary" onClick={() => setAdding(false)}>Cancel</button><button className="primary" disabled={busy || (!links.length && !files.length)} onClick={addItems}><Send size={15} /> {asVersion ? `Send v${r.version + 1}` : "Add"}</button></div>
          </div>
        )}
        {older.length > 0 && (
          <div className="rv-old">
            <button type="button" className="rv-old-toggle" onClick={() => setShowOld((v) => !v)}>{showOld ? <ChevronDown size={15} /> : <ChevronRight size={15} />} Earlier versions ({olderVersions.map((v) => "v" + v).join(", ")})</button>
            {showOld && olderVersions.map((v) => (<div key={v} className="rv-old-group"><h4>Version {v}</h4><ItemGroups reviewId={r.id} items={older.filter((i) => i.version === v)} notify={notify} edit={editApi} /></div>))}
          </div>
        )}
      </section>

            ) : (
              <>
        {view === "history" ? (
          <ol className="rv-hist">
            {r.comments.map((c) => {
              const who = c.author.id === me?.user?.id ? "You" : nameOf(c.author);
              const text = c.kind === "APPROVED" ? "approved" : c.kind === "CHANGES" ? "asked for changes" : c.kind === "VERSION" ? `uploaded version ${c.version}${c.body && !/^Uploaded version/.test(c.body) ? `: ${c.body}` : ""}` : c.kind === "COMMENT" ? `commented: “${c.body.length > 90 ? c.body.slice(0, 90) + "…" : c.body}”` : c.body;
              const sysLike = SYS_KINDS.has(c.kind) && c.kind !== "SYSTEM";
              const HIcon = HIST_ICON[c.kind] || History;
              return (
                <li key={c.id} className={"h-" + c.kind.toLowerCase()}>
                  <span className="rv-h-ico"><HIcon size={15} /></span>
                  <span className="rv-h-body">
                    <span className="rv-h-line"><b>{sysLike ? "" : who + " "}</b>{c.kind === "COMMENT" ? (c.body ? "commented" : "shared attachments") : sysLike ? <>{text}<small> · {who}</small></> : text}{c.kind !== "SYSTEM" && c.version ? <i className="rv-v">v{c.version}</i> : null}</span>
                    {c.kind === "COMMENT" && c.body && <span className="rv-h-quote">“{c.body.length > 90 ? c.body.slice(0, 90) + "…" : c.body}”</span>}
                    {c.kind === "COMMENT" && c.attachments?.length > 0 && <span className="rv-h-att"><Paperclip size={12} /> {c.attachments.length} attachment{c.attachments.length === 1 ? "" : "s"}</span>}
                  </span>
                  <time>{fmtDateTime(c.createdAt)}</time>
                </li>
              );
            })}
          </ol>
        ) : (<>
        <ul className="rv-log rv-threads" ref={logRef}>
          {tops.map((c) => <CommentNode key={c.id} c={c} kids={kids} depth={0} ctx={threadCtx} />)}
        </ul>
        <Composer value={comment} setValue={setComment} busy={busy} notify={notify} placeholder="Write a comment… paste a screenshot, attach files or links (Ctrl+Enter to send)" onSend={(body, l, f) => threadCtx.send(undefined, body, l, f)} />
        </>)}
              </>
            )}
          </div>
        </div>
        <aside className="rv-dash-side" aria-label="Details">
      {r.description && <p className="rv-desc">{r.description}</p>}
      <section className="rv-own" aria-label="Who is involved">
        <div><small>Submitted by</small><b><Avatar name={nameOf(r.requester)} /> {r.isRequester ? "You" : nameOf(r.requester)}</b><span>{r.submitterTeam ? `${r.submitterTeam.name} team` : "No team recorded"}</span></div>
        <div><small>{r.ownerTeams?.length > 1 ? "Teams" : "Team"}</small><b><Users size={14} /> {ownerOf(r) || "Not routed to a team"}</b><span>{r.ownerTeam ? "Can see it and pick the reviewer" : r.teams?.length ? "Every member reviews" : "Individual reviewers"}</span></div>
        <div><small>Responsible reviewer</small><b>{r.responsible ? <><Avatar name={nameOf(r.responsible)} /> {r.responsibleId === me?.user?.id ? "You" : nameOf(r.responsible)}</> : "Not assigned yet"}</b><span>{r.responsible ? "Makes the call for the team" : r.ownerTeam ? "Waiting for the team" : ""}</span></div>
        <div className={"rv-next " + (r.pendingAction?.code || "").toLowerCase()}><small>Next step</small><b>{r.pendingAction?.text}</b><span>{r.pendingAction?.by === "team" ? "Team action" : r.pendingAction?.by === "requester" ? (r.isRequester ? "Your action" : "Requester's action") : r.pendingAction?.by === "reviewer" ? "Reviewer's action" : ""}</span></div>
        {r.canAssign && (
          <div className="rv-own-actions">
            {r.inOwnerTeam && !r.isResponsible && !r.isRequester && <button className="btn-soft sm" disabled={busy} onClick={takeIt}><UserCheck size={14} /> I'll review this</button>}
            <button className="btn-soft sm" disabled={busy} onClick={openAssign}><Users size={14} /> {r.ownerTeam || r.responsible ? "Reassign" : "Assign"}</button>
          </div>
        )}
      </section>
      {assignOpen && (
        <section className="rv-sec rv-assign">
          <h3>Route and assign <small>Nothing is deleted. Each change is added to the history.</small></h3>
          <div className="rv-field"><span>Teams <i>pick one or more</i></span>
            <div className="rv-chips">
              {(people?.teams || []).map((t) => (
                <button type="button" key={t.id} aria-pressed={teamSel.includes(t.id)} className={"rv-chip" + (teamSel.includes(t.id) ? " on" : "")} onClick={() => { setTeamSel((c) => (c.includes(t.id) ? c.filter((x) => x !== t.id) : [...c, t.id])); setRespSel(""); }}>{teamSel.includes(t.id) ? <Check size={14} /> : <Users size={14} />} {t.name}</button>
              ))}
              {!people && <small className="muted">Loading…</small>}
            </div>
          </div>
          <label className="rv-field"><span>Responsible reviewer</span>
            <select value={respSel} onChange={(e) => setRespSel(e.target.value)} disabled={!people}>
              <option value="">{teamSel.length ? "Team picks later (every member is told)" : "Nobody"}</option>
              {(people?.users || []).filter((u) => u.id !== r.requesterId && (!teamSel.length || teamSel.some((tid) => (people.teams.find((t) => t.id === tid)?.userIds || []).includes(u.id)))).map((u) => <option key={u.id} value={u.id}>{nameOf(u)}</option>)}
            </select></label>
          <div className="rv-add-foot"><button className="secondary" onClick={() => setAssignOpen(false)}>Cancel</button><button className="primary" disabled={busy || !people || (sameList(teamSel, r.ownerTeamIds || []) && respSel === (r.responsibleId || ""))} onClick={saveAssign}>Save</button></div>
        </section>
      )}

      <section className="rv-sec">
        <div className="rv-sec-head"><h3>Reviewers <small>{r.counts.approved} of {r.counts.total} approved</small></h3></div>
        <div className="rv-progress" aria-hidden><i className="ok" style={{ width: `${(r.counts.approved / Math.max(1, r.counts.total)) * 100}%` }} /><i className="chg" style={{ width: `${(r.counts.changes / Math.max(1, r.counts.total)) * 100}%` }} /></div>
        {r.teams.length > 0 && <div className="rv-teams">{r.teams.map((t) => <span key={t.id} className="chip-link"><Users size={12} /> {t.name}</span>)}</div>}
        {!r.reviewers.length && <small className="muted">{r.ownerTeam ? `Nobody is assigned yet. Anyone in ${ownerOf(r)} can take it or hand it to a teammate.` : "No reviewers on this request."}</small>}
        <ul className="rv-reviewers">
          {r.reviewers.map((x) => { const d = DECISION[x.decision]; return (
            <li key={x.userId}>
              <Avatar name={nameOf(x.user)} />
              <span className="rv-r-main"><b>{x.userId === me?.user?.id ? "You" : nameOf(x.user)}{x.userId === r.responsibleId && <em className="rv-resp">Responsible</em>}</b>{x.note && <small>“{x.note}”</small>}</span>
              <span className={"rv-dec " + d.cls}><d.Icon size={14} /> {d.label}</span>
            </li>); })}
        </ul>
      </section>

      {(r.ticket || ((r.isRequester || isAdminUser) && r.status !== "CANCELLED")) && (
        <section className="rv-sec rv-capproval">
          <div className="rv-sec-head"><h3><TicketIcon size={15} /> Client approval <small>shared only through the client's ticket</small></h3>
            {(r.isRequester || isAdminUser) && r.status !== "CANCELLED" && <button className="btn-soft sm" onClick={openTicket}>{r.ticket ? "Change ticket" : "Link a client ticket"}</button>}</div>
          {r.ticket
            ? <p className="rv-client-line"><b>{r.ticket.key}</b> · {r.ticket.title} <small>{r.ticket.organization?.name}</small>{r.sharedWithClientAt && <span className="rv-dec ok"><CheckCircle2 size={13} /> Shared {fmtDate(r.sharedWithClientAt)}</span>}</p>
            : <small className="muted">No client ticket linked. Link one if the client needs to approve this.</small>}
          {r.ticket && !r.canShare && !r.sharedWithClientAt && r.shareBlockedReason && <small className="muted">{r.shareBlockedReason}</small>}
          {ticketOpen && (
            <div className="rv-add">
              <select value={ticketSel} onChange={(e) => setTicketSel(e.target.value)} aria-label="Client ticket"><option value="">{tickets === null ? "Loading tickets…" : "No client ticket"}</option>{(tickets || []).map((t) => <option key={t.id} value={t.id}>{t.key} · {t.title} · {t.organization?.name}</option>)}</select>
              <div className="rv-add-foot"><button className="secondary" onClick={() => setTicketOpen(false)}>Cancel</button><button className="primary" disabled={busy || tickets === null || ticketSel === (r.ticketId || "")} onClick={saveTicket}>Save</button></div>
            </div>
          )}
          {r.canShare && !shareOpen && <div><button className="btn-soft sm" onClick={openShare}><Share2 size={14} /> {r.sharedWithClientAt ? "Share again" : "Share with client"}</button></div>}
          {shareOpen && (
            <div className="rv-add">
              <label className="rv-field"><span>Message the client will see on {r.ticket?.key}</span>
                <textarea rows={6} value={shareText} onChange={(e) => setShareText(e.target.value)} maxLength={4000} /></label>
              <small className="muted">Only this text goes to the client, as a client-visible comment on their ticket. This review's conversation, notes and files stay internal.</small>
              <div className="rv-add-foot"><button className="secondary" onClick={() => setShareOpen(false)}>Cancel</button><button className="primary" disabled={busy || !shareText.trim()} onClick={sendShare}><Send size={15} /> Share on ticket</button></div>
            </div>
          )}
        </section>
      )}

      {canReview && (
        <section className="rv-sec rv-decide">
          <h3>{r.myDecision && r.myDecision !== "PENDING" ? `You ${r.myDecision === "APPROVED" ? "approved" : "asked for changes"}. Change your mind?` : "Your decision"}</h3>
          <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Comment (required when you ask for changes)" maxLength={2000} />
          <div className="rv-decide-btns">
            <button className="rv-approve" disabled={busy} onClick={() => decide("APPROVED")}><Check size={16} /> Approve</button>
            <button className="rv-changes" disabled={busy || !note.trim()} onClick={() => decide("CHANGES_REQUESTED")} title={!note.trim() ? "Write what to change first" : ""}><MessageSquareWarning size={16} /> Request changes</button>
          </div>
        </section>
      )}

        </aside>
      </div>
    </div>
  );
}

/* ---------- page ---------- */
export default function ReviewsPage({ me, notify }) {
  const loc = useLocation();
  const navigate = useNavigate();
  const [rows, setRows] = useState(null);
  const [tab, setTab] = useState("todo");
  const [q, setQ] = useState("");
  const [fStatus, setFStatus] = useState("");
  const [fTeam, setFTeam] = useState("");
  const [fClient, setFClient] = useState("");
  const [fResp, setFResp] = useState(""); // "" anyone | me | none
  const [showNew, setShowNew] = useState(false);
  const openId = new URLSearchParams(loc.search).get("open");
  const isAdmin = can(me, "admin.view");

  const load = useCallback(() => api.get("/reviews").then((r) => setRows(r.data)).catch((e) => { notify?.(err(e, "Could not load reviews"), "error"); setRows([]); }), [notify]);
  useEffect(() => { load(); }, [load]);

  const groups = useMemo(() => {
    const all = rows || [];
    return {
      todo: all.filter((r) => r.myDecision === "PENDING" && live(r)),
      mine: all.filter((r) => r.isRequester),
      team: all.filter((r) => r.forMyTeam),
      all,
    };
  }, [rows]);
  const teamOptions = useMemo(() => [...new Map((rows || []).flatMap((r) => r.ownerTeams || []).map((t) => [t.id, t.name])).entries()], [rows]);
  const clientOptions = useMemo(() => [...new Map((rows || []).filter((r) => r.client).map((r) => [r.client.id, r.client.name])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [rows]);
  const filtering = !!(fStatus || fTeam || fResp || fClient);
  useEffect(() => { if (rows && tab === "todo" && !groups.todo.length && groups.mine.length) setTab("mine"); }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const hay = (r) => [r.key, r.client?.name, r.title, nameOf(r.requester), r.submitterTeam?.name, (r.ownerTeams || []).map((t) => t.name).join(" "), r.responsible ? nameOf(r.responsible) : "", ...(r.products || [])].join(" ").toLowerCase();
  const shown = (groups[tab] || []).filter((r) => (!q || hay(r).includes(q.toLowerCase()))
    && (!fStatus || r.status === fStatus)
    && (!fTeam || (r.ownerTeamIds || []).includes(fTeam))
    && (!fClient || r.organizationId === fClient)
    && (!fResp || (fResp === "me" ? r.isResponsible : !r.responsibleId)));
  const select = (id) => navigate(id ? `/reviews?open=${id}` : "/reviews", { replace: true });

  // Opened from a notification or email link for a review that is not in the current tab: show it anyway.
  useEffect(() => { if (openId && rows && !shown.some((r) => r.id === openId) && (rows || []).some((r) => r.id === openId)) setTab("all"); }, [openId, rows]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabs = [["todo", "To review", groups.todo.length], ["team", "My team", groups.team.filter(live).length], ["mine", "Mine", groups.mine.length], ...(isAdmin ? [["all", "All", groups.all.length]] : [])];

  return (
    <div className={"rv-page" + (openId ? " has-open" : "")}>
      <aside className="rv-list">
        <div className="rv-list-head">
          <div className="rv-tabs" role="tablist">{tabs.map(([k, label, n]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{label}{n > 0 && <i>{n}</i>}</button>)}</div>
          {can(me, "review.request") && <button className="primary rv-new-btn" onClick={() => setShowNew(true)}><Plus size={16} /> New review</button>}
        </div>
        <div className="rv-search wide"><Search size={15} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search number, client, title, product…" aria-label="Search reviews" /></div>
        <div className="rv-filters">
          <select value={fStatus} onChange={(e) => setFStatus(e.target.value)} aria-label="Filter by status"><option value="">Any status</option>{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select>
          <select value={fClient} onChange={(e) => setFClient(e.target.value)} aria-label="Filter by client"><option value="">Any client</option>{clientOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
          <select value={fTeam} onChange={(e) => setFTeam(e.target.value)} aria-label="Filter by owning team"><option value="">Any team</option>{teamOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
          <select value={fResp} onChange={(e) => setFResp(e.target.value)} aria-label="Filter by responsible reviewer"><option value="">Anyone responsible</option><option value="me">Me</option><option value="none">Not assigned</option></select>
          {filtering && <button type="button" className="rv-clear" onClick={() => { setFStatus(""); setFTeam(""); setFResp(""); setFClient(""); }}>Clear</button>}
        </div>
        <div className="rv-rows">
          {rows === null && <small className="muted pad">Loading…</small>}
          {rows && !shown.length && (
            <EmptyState icon={<Eye size={26} />} title={filtering || q ? "Nothing matches" : tab === "todo" ? "Nothing waiting for you" : tab === "team" ? "Nothing sent to your team" : "No reviews here yet"} text={filtering || q ? "Try clearing the filters or the search." : tab === "todo" ? "When someone asks you to review something, it shows up here and in your email." : tab === "team" ? "Reviews routed to a team you are in show up here, so you can take one or hand it to a teammate." : can(me, "review.request") ? "Use New review to share links or files for review." : "Reviews you are part of will appear here."} />
          )}
          {shown.map((r) => {
            const st = STATUS[r.status];
            return (
              <button key={r.id} className={"rv-row" + (openId === r.id ? " on" : "")} onClick={() => select(r.id)}>
                <span className="rv-row-id">{r.key && <span className="rv-key sm">{r.key}</span>}{r.client && <span className="rv-cchip sm"><Building2 size={11} /> {r.client.name}</span>}</span>
                <span className="rv-row-top"><b>{r.title}</b><span className={"rv-status " + st.cls}>{st.label}</span></span>
                <span className="rv-row-sub">
                  <span>{r.isRequester ? "You" : nameOf(r.requester)}{r.submitterTeam ? ` (${r.submitterTeam.name})` : ""}</span><span>·</span><span>v{r.version}</span><span>·</span><span>{r.itemCount} item{r.itemCount === 1 ? "" : "s"}</span>
                  {r.dueDate && <><span>·</span><span className={isLate(r) ? "late" : ""}>due {fmtDate(r.dueDate)}</span></>}
                </span>
                <span className="rv-row-own">
                  <span title="Teams"><Users size={12} /> {ownerOf(r) || "No team"}</span>
                  <span title="Responsible reviewer"><UserCheck size={12} /> {r.responsible ? (r.isResponsible ? "You" : nameOf(r.responsible)) : "Not assigned"}</span>
                </span>
                {r.products?.length > 0 && <span className="rv-row-prods"><Package size={12} /> {r.products.slice(0, 2).join(", ")}{r.products.length > 2 ? ` +${r.products.length - 2}` : ""}</span>}
                <span className="rv-row-next">{r.pendingAction?.text}</span>
                <span className="rv-row-prog"><span className="rv-row-bar"><i className="ok" style={{ width: `${(r.counts.approved / Math.max(1, r.counts.total)) * 100}%` }} /><i className="chg" style={{ width: `${(r.counts.changes / Math.max(1, r.counts.total)) * 100}%` }} /></span><em>{r.counts.approved}/{r.counts.total}</em></span>
                {r.myDecision === "PENDING" && live(r) && <span className="rv-you">Waiting for you</span>}
              </button>
            );
          })}
        </div>
      </aside>
      <main className="rv-main">
        {openId
          ? <><button className="rv-back" onClick={() => select(null)}>← All reviews</button><ReviewDetail key={openId} id={openId} me={me} notify={notify} onChanged={load} /></>
          : <div className="rv-detail rv-empty"><EmptyState icon={<Eye size={28} />} title="Pick a review" text="Open one from the list to see links, files, who has approved, and the conversation." /></div>}
      </main>
      {showNew && <NewReviewWindow me={me} notify={notify} onClose={() => setShowNew(false)} onCreated={(r) => { setShowNew(false); setTab("mine"); load(); select(r.id); }} />}
    </div>
  );
}
