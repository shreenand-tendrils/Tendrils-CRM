import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Paperclip, Send, Check, X } from "lucide-react";
import { api } from "../../api";
import { ACCEPT, uploadFile, uploadErrorText } from "../../lib/files";
import PasteTextarea, { imageIds, textOnly, withImages } from "../ui/PasteTextarea";
import FileRow from "../ui/FileRow";

const MAX_DRAFT = 10;
const displayName = (u) => u.name || u.email || "Teammate";

/**
 * One composer for everything people write on a ticket or task: a new comment, a reply, or an edit.
 * It takes text, pasted screenshots, files (button, drag and drop, paste) and @mentions, so a reply can do
 * everything a comment can. Ctrl/Cmd+Enter sends, Esc cancels a reply or an edit.
 *
 * onSubmit({ body, attachmentIds, mentionIds, visibility }) must return a promise; throw to show an error and keep the text.
 */
export default function CommentComposer({
  mode = "new", // new | reply | edit
  target = {}, users = [], me, mentions = false, withVisibility = false, forcedInternal = false,
  initialText = "", placeholder = "Write a comment… paste a screenshot or drop files here", submitLabel, hint,
  rows = 2, allowEmpty = false, autoFocus = false, onSubmit, onCancel, notify,
}) {
  const edit = mode === "edit";
  const [text, setText] = useState(initialText);
  const [chips, setChips] = useState([]); // files chosen for the comment being written
  const [mentionMap, setMentionMap] = useState({});
  const [visibility, setVisibility] = useState("CLIENT");
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [err, setErr] = useState("");
  const [pos, setPos] = useState(null);
  const picker = useRef(null);
  const box = useRef(null);
  const fail = (m) => { setErr(m); notify?.(m, "error"); };

  useEffect(() => { if (autoFocus) box.current?.querySelector("textarea")?.focus({ preventScroll: false }); }, [autoFocus]);

  // ---- files for this comment ----
  const addDraft = async (list) => {
    if (edit) return;
    setErr("");
    let count = chips.length;
    for (const f of Array.from(list || [])) {
      if (count >= MAX_DRAFT) { fail(`You can attach up to ${MAX_DRAFT} files to one comment.`); break; }
      count += 1;
      const tmp = `tmp-${Date.now()}-${Math.random()}`;
      setChips((c) => [...c, { id: tmp, originalName: f.name, size: f.size, mimeType: f.type, busy: true }]);
      try {
        const up = await uploadFile(f, target, { draft: true });
        setChips((c) => c.map((x) => (x.id === tmp ? { ...up, busy: false } : x)));
      } catch (e) {
        setChips((c) => c.filter((x) => x.id !== tmp));
        fail(uploadErrorText(e, f));
      }
    }
  };
  const dropChip = async (c) => {
    setChips((x) => x.filter((y) => y.id !== c.id));
    try { await api.delete(`/files/${c.id}`); } catch { /* an unsent draft: nothing else to clean up */ }
  };
  const pick = (e) => {
    const selected = Array.from(e.currentTarget.files || []);
    e.currentTarget.value = "";
    if (selected.length) addDraft(selected);
  };
  const onDrop = (e) => { e.preventDefault(); setDrag(false); if (!edit && e.dataTransfer?.files?.length) addDraft(e.dataTransfer.files); };

  // ---- @mentions ----
  const plain = textOnly(text);
  const match = mentions ? /(?:^|\s)@([\w.-]*)$/.exec(plain) : null;
  const query = match ? match[1].toLowerCase() : null;
  const suggestions = query === null ? [] : users
    .filter((u) => u.id !== me?.user?.id && (displayName(u).toLowerCase().includes(query) || (u.email || "").toLowerCase().includes(query)))
    .slice(0, 6);
  useEffect(() => {
    if (!suggestions.length || !box.current) { setPos(null); return undefined; }
    const place = () => {
      const rect = box.current?.getBoundingClientRect();
      if (!rect) return;
      setPos({ left: Math.max(8, rect.left + 10), top: rect.top >= 246 ? rect.top - 238 : Math.min(window.innerHeight - 238, rect.bottom + 6), width: Math.max(180, Math.min(340, rect.width - 20)) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [suggestions.length, text]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickMention = (u) => {
    const token = `@${displayName(u)}`;
    setMentionMap((cur) => ({ ...cur, [token]: u.id }));
    setText((cur) => withImages(textOnly(cur).replace(/@([\w.-]*)$/, `${token} `), imageIds(cur)));
  };
  const mentionIds = [...new Set(Object.entries(mentionMap).filter(([token]) => plain.includes(token)).map(([, id]) => id))];

  const unchanged = edit && text.trim() === initialText.trim();
  const empty = !text.trim() && !chips.length && !(edit && allowEmpty);
  const uploading = chips.some((c) => c.busy);
  const send = async () => {
    if (empty || unchanged || busy || uploading) return;
    setBusy(true); setErr("");
    try {
      const ok = await onSubmit({ body: text.trim(), attachmentIds: chips.map((c) => c.id), mentionIds, visibility: forcedInternal ? "INTERNAL" : visibility });
      if (ok !== false) { setText(""); setChips([]); setMentionMap({}); }
    } catch (e) { fail(e.response?.data?.error || e.message || "Could not post the comment"); }
    finally { setBusy(false); }
  };
  const cancel = () => {
    chips.filter((c) => !c.busy).forEach((c) => { api.delete(`/files/${c.id}`).catch(() => {}); }); // unsent drafts leave nothing behind
    onCancel?.();
  };
  const label = submitLabel || (edit ? "Save" : mode === "reply" ? "Reply" : "Comment");
  const Icon = edit ? Check : Send;

  return (
    <div ref={box} className={`composer ct-composer ${mode}${drag ? " over" : ""}`} onDragOver={(e) => { if (!edit) { e.preventDefault(); setDrag(true); } }} onDragLeave={() => setDrag(false)} onDrop={onDrop}>
      <PasteTextarea
        value={text} rows={rows} onChange={setText} target={target} aria-label={edit ? "Edit comment" : mode === "reply" ? "Reply" : "Comment"}
        placeholder={placeholder}
        onOtherFile={(f) => addDraft([f])} onError={fail}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
          else if (e.key === "Escape" && onCancel) { e.preventDefault(); cancel(); }
        }}
      />
      {suggestions.length > 0 && pos && createPortal(
        <div className="disc-mention-menu disc-mention-menu-portal" role="listbox" aria-label="Mention someone" style={pos}>
          {suggestions.map((u) => (
            <button key={u.id} type="button" role="option" onMouseDown={(e) => { e.preventDefault(); pickMention(u); }}>
              <span className="disc-mention-avatar">{displayName(u).slice(0, 1).toUpperCase()}</span>
              <span><b>{displayName(u)}</b><small>{u.email}</small></span>
            </button>
          ))}
        </div>, document.body,
      )}
      {chips.length > 0 && <div className="composer-chips">{chips.map((c) => <FileRow key={c.id} file={c} compact busy={c.busy} onRemove={dropChip} />)}</div>}
      {err && <small className="hint file-err" role="alert">{err}</small>}
      <div className="composer-bar">
        {!edit && (
          <>
            <button type="button" className="btn-soft sm" title="Attach files from your device" onClick={() => picker.current?.click()}><Paperclip size={15} /> Attach</button>
            <input ref={picker} type="file" multiple accept={ACCEPT} onChange={pick} hidden />
          </>
        )}
        {withVisibility && !forcedInternal && !edit && <select value={visibility} onChange={(e) => setVisibility(e.target.value)} aria-label="Comment visibility"><option value="CLIENT">Visible to client</option><option value="INTERNAL">Internal note</option></select>}
        {forcedInternal && !edit && <em className="note-pill" title="This thread is an internal note, so replies stay internal">Internal reply</em>}
        <small className="hint composer-hint">{hint || (onCancel ? "Ctrl+Enter to send · Esc to cancel" : "Ctrl+Enter to send")}</small>
        {onCancel && <button type="button" className="secondary sm" onClick={cancel}><X size={14} /> Cancel</button>}
        <button type="button" className="primary" disabled={busy || uploading || empty || unchanged} onClick={send}><Icon size={14} /> {busy ? (edit ? "Saving…" : "Sending…") : label}</button>
      </div>
    </div>
  );
}
