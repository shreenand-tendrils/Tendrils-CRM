import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquare, Pencil, SmilePlus, Trash2 } from "lucide-react";
import { api } from "../../api";
import { imageIds } from "../ui/PasteTextarea";
import RichText from "../ui/RichText";
import Avatar from "../ui/Avatar";
import FileRow from "../ui/FileRow";
import CommentComposer from "./CommentComposer";
import { fmtDateTime } from "../../lib/dates";
import { QUICK, buildThread, countReplies, repliesLabel, toggleReaction } from "../../lib/commentThread";
import "../../styles/comment-thread.css";

const nameOf = (u) => u?.name || u?.email || "Someone";

/** The emoji palette. Fixed to the screen so it never gets clipped by a scrolling window; opens upwards when there is room. */
function Picker({ anchor, active, onPick, onClose }) {
  const [style, setStyle] = useState(null);
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const narrow = window.innerWidth <= 720;
    const w = narrow ? 4 * 38 + 14 : QUICK.length * 36 + 14;
    const h = narrow ? 2 * 38 + 14 : 50;
    setStyle({
      width: w,
      left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)),
      top: r.top - h - 6 >= 8 ? r.top - h - 6 : Math.min(window.innerHeight - h - 8, r.bottom + 6),
    });
  }, [anchor]);
  useEffect(() => {
    const away = (e) => { if (!anchor.contains(e.target) && !e.target.closest?.(".ct-picker")) onClose(); };
    const esc = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", away); document.addEventListener("keydown", esc);
    window.addEventListener("scroll", onClose, true); window.addEventListener("resize", onClose);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); window.removeEventListener("scroll", onClose, true); window.removeEventListener("resize", onClose); };
  }, [anchor, onClose]);
  if (!style) return null;
  return createPortal(
    <div className="ct-picker" role="menu" aria-label="Pick a reaction" style={style}>
      {QUICK.map((e) => <button type="button" role="menuitem" key={e} className={active.includes(e) ? "on" : ""} aria-label={`React ${e}`} onClick={() => onPick(e)}>{e}</button>)}
    </div>, document.body,
  );
}

/** One comment: avatar + clickable thread line (collapse), text, files, reactions, Reply / Edit, and its nested replies. */
function Node({ c, depth, ctx }) {
  const { kids, me, kind, staff, canComment, canModerate, users, notify, react, reply, saveEdit, remove, delProp, inlineDeletable, nameFor, target } = ctx;
  const myId = me?.user?.id;
  const mine = c.authorId === myId;
  const [collapsed, setCollapsed] = useState(false);
  const [mode, setMode] = useState(null); // null | reply | edit
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickBtn = useRef(null);
  const replies = kids.get(c.id) || [];
  const total = countReplies(c.id, kids);
  const reacts = c.reactions || [];
  const internal = c.visibility === "INTERNAL" && kind === "ticket";
  const inText = new Set(imageIds(c.body)); // pasted screenshots already show inside the text
  const extra = (c.attachments || []).filter((a) => !inText.has(a.id));
  const canDelete = kind === "task" && (mine || canModerate);

  return (
    <li className={`ct-node${internal ? " internal" : ""}${mine ? " own" : ""}${collapsed ? " collapsed" : ""}`} id={`comment-${c.id}`}>
      <div className="ct-rail">
        <Avatar name={nameOf(c.author)} />
        {!collapsed && <button type="button" className="ct-line" aria-label="Collapse this thread" title="Collapse this thread" onClick={() => setCollapsed(true)} />}
      </div>
      <div className="ct-main">
        <div className="ct-head">
          <b>{nameOf(c.author)}</b>
          {internal && <em className="note-pill">Internal note</em>}
          <time dateTime={c.createdAt} title={fmtDateTime(c.createdAt)}>{fmtDateTime(c.createdAt)}</time>
          {c.editedAt && <em className="ct-edited" title={`Edited ${fmtDateTime(c.editedAt)}`}>edited</em>}
          {collapsed && <button type="button" className="ct-expand" onClick={() => setCollapsed(false)}>[+] {total ? repliesLabel(total) : "expand"}</button>}
        </div>
        {!collapsed && (
          <>
            {mode === "edit" ? (
              <CommentComposer mode="edit" target={target} users={users} me={me} mentions={kind === "ticket"} initialText={c.body} allowEmpty={(c.attachments || []).length > 0}
                autoFocus rows={3} notify={notify} onCancel={() => setMode(null)} onSubmit={async (v) => { await saveEdit(c, v); setMode(null); }} />
            ) : (
              c.body && <div className="ct-body"><RichText text={c.body} canDelete={inlineDeletable(c)} /></div>
            )}
            {mode !== "edit" && extra.length > 0 && <div className="cm-files ct-files">{extra.map((a) => <FileRow key={a.id} file={a} compact {...delProp(a)} sub={`${a.mimeType?.split("/")[1]?.toUpperCase() || "FILE"} · sent with this comment`} />)}</div>}
            {mode !== "edit" && reacts.length > 0 && (
              <div className="ct-reacts">
                {reacts.map((g) => {
                  const on = g.userIds.includes(myId);
                  const who = g.userIds.map((u) => (u === myId ? "You" : nameFor(u))).join(", ");
                  return (
                    <button type="button" key={g.emoji} disabled={!canComment} className={`ct-react${on ? " mine" : ""}`} onClick={() => react(c, g.emoji)} title={who} aria-pressed={on} aria-label={`${g.emoji} ${g.userIds.length}: ${who}`}>
                      <span>{g.emoji}</span><i>{g.userIds.length}</i>
                    </button>
                  );
                })}
              </div>
            )}
            {mode !== "edit" && (
              <div className="ct-actions">
                {canComment && (
                  <button type="button" ref={pickBtn} onClick={() => setPickerOpen((v) => !v)} aria-haspopup="true" aria-expanded={pickerOpen}><SmilePlus size={14} /> React</button>
                )}
                {canComment && <button type="button" onClick={() => setMode(mode === "reply" ? null : "reply")} aria-expanded={mode === "reply"}><MessageSquare size={14} /> Reply</button>}
                {mine && <button type="button" onClick={() => setMode("edit")}><Pencil size={14} /> Edit</button>}
                {canDelete && <button type="button" className="danger" onClick={() => remove(c, total)} aria-label="Delete comment"><Trash2 size={14} /> Delete</button>}
                {replies.length > 0 && <button type="button" onClick={() => setCollapsed(true)}>Hide {repliesLabel(total)}</button>}
              </div>
            )}
            {pickerOpen && pickBtn.current && <Picker anchor={pickBtn.current} active={reacts.filter((g) => g.userIds.includes(myId)).map((g) => g.emoji)} onClose={() => setPickerOpen(false)} onPick={(e) => { react(c, e); setPickerOpen(false); }} />}
            {mode === "reply" && (
              <CommentComposer mode="reply" target={target} users={users} me={me} mentions={kind === "ticket"} withVisibility={kind === "ticket" && staff} forcedInternal={internal}
                placeholder={`Reply to ${mine ? "yourself" : nameOf(c.author)}…`} autoFocus rows={2} notify={notify}
                onCancel={() => setMode(null)} onSubmit={async (v) => { await reply(c, v); setMode(null); }} />
            )}
            {replies.length > 0 && (
              <ul className={`ct-replies${depth >= 4 ? " flat" : ""}`}>
                {replies.map((k) => <Node key={k.id} c={k} depth={depth + 1} ctx={ctx} />)}
              </ul>
            )}
          </>
        )}
      </div>
    </li>
  );
}

/**
 * The comments of a ticket or task as Reddit-style threads: reply to any comment or reply, collapse a thread by clicking its line,
 * edit your own, react with emojis. `base` is "/tickets/:id" or "/tasks/:id". The parent owns the list (comments / setComments / reload).
 */
export default function CommentThread({ comments, setComments, reload, base, kind, target, me, users = [], staff = false, canComment = true, canModerate = false, delProp = () => ({}), inlineDeletable = () => false, notify, onChanged }) {
  const { tops, kids } = useMemo(() => buildThread(comments), [comments]);
  const names = useMemo(() => new Map([...users.map((u) => [u.id, nameOf(u)]), ...comments.map((c) => [c.authorId, nameOf(c.author)])]), [users, comments]);
  const err = (e, fb) => e?.response?.data?.error || fb;

  const react = async (c, emoji) => {
    const uid = me?.user?.id;
    if (!uid) return;
    const apply = (fn) => setComments((list) => (list || []).map((x) => (x.id === c.id ? { ...x, reactions: fn(x.reactions || []) } : x)));
    apply((l) => toggleReaction(l, emoji, uid)); // instant, then confirmed (or undone) by the server
    try { const { data } = await api.put(`${base}/comments/${c.id}/reaction`, { emoji }); apply(() => data.reactions); }
    catch (e) { apply((l) => toggleReaction(l, emoji, uid)); notify?.(err(e, "Could not save your reaction"), "error"); }
  };
  const reply = async (parent, v) => {
    await api.post(`${base}/comments`, { body: v.body, parentId: parent.id, attachmentIds: v.attachmentIds, ...(kind === "ticket" ? { visibility: staff ? v.visibility : "CLIENT", mentionIds: v.mentionIds } : {}) });
    await reload(); onChanged?.();
  };
  const saveEdit = async (c, v) => {
    await api.patch(`${base}/comments/${c.id}`, { body: v.body, ...(kind === "ticket" ? { mentionIds: v.mentionIds } : {}) });
    await reload(); onChanged?.(); notify?.("Comment updated");
  };
  const remove = async (c, repliesCount) => {
    if (repliesCount > 0 && !window.confirm("Delete this comment? Its replies stay in the discussion.")) return;
    try { await api.delete(`${base}/comments/${c.id}`); await reload(); onChanged?.(); }
    catch (e) { notify?.(err(e, "Could not delete the comment"), "error"); }
  };

  const ctx = { kids, me, kind, staff, canComment, canModerate, users, notify, react, reply, saveEdit, remove, delProp, inlineDeletable, target, nameFor: (id) => names.get(id) || "Someone" };
  return <ul className="ct-thread" aria-label="Comments">{tops.map((c) => <Node key={c.id} c={c} depth={0} ctx={ctx} />)}</ul>;
}
