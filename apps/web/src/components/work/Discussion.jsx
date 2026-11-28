import { useCallback, useEffect, useRef, useState } from "react";
import { UploadCloud, MessageSquare, Files } from "lucide-react";
import { api } from "../../api";
import { ACCEPT, uploadFile, uploadErrorText } from "../../lib/files";
import Avatar from "../ui/Avatar";
import FileRow from "../ui/FileRow";
import CommentComposer from "./CommentComposer";
import CommentThread from "./CommentThread";
import { fmtDate, fmtDateTime } from "../../lib/dates";

const when = (d) => fmtDateTime(d);

/**
 * Comments and files in one place, for tickets and tasks.
 * - Comments are Reddit-style threads: reply to any comment or reply, collapse a thread, edit your own, react with emojis.
 * - "Files" shows the record's own files and, separately, the files people sent inside comments.
 * - The composer (new comment and replies alike) takes text, pasted screenshots, files (button, drag and drop, paste) and @mentions.
 */
export default function Discussion({ kind, id, me, users = [], staff = false, canUpload = true, canComment = true, canModerate = false, requesterId = null, onChanged, onCount, notify, refreshKey, focusKey = 0 }) {
  const base = kind === "ticket" ? `/tickets/${id}` : `/tasks/${id}`;
  const target = kind === "ticket" ? { ticketId: id } : { taskId: id };
  const noun = kind === "ticket" ? "ticket" : "task";
  const [comments, setComments] = useState(null);
  const [files, setFiles] = useState([]);
  const [view, setView] = useState("comments");
  const [drag, setDrag] = useState(false);
  const [err, setErr] = useState("");
  const [ownUploading, setOwnUploading] = useState(false);
  const ownPicker = useRef(null);
  const composerRef = useRef(null);
  const fail = (m) => { setErr(m); notify?.(m, "error"); };

  const load = useCallback(async () => {
    const [c, f] = await Promise.all([
      api.get(`${base}/comments`).then((r) => r.data).catch(() => []),
      api.get(`${base}/attachments`).then((r) => r.data).catch(() => []),
    ]);
    setComments(c); setFiles(f);
  }, [base]);
  useEffect(() => { setComments(null); setErr(""); load(); }, [load, refreshKey]);

  const commentFiles = (comments || []).flatMap((c) => (c.attachments || []).map((a) => ({ ...a, by: c.author?.name || c.author?.email, at: c.createdAt })));
  useEffect(() => { if (comments) onCount?.({ comments: comments.length, files: files.length + commentFiles.length }); }, [comments, files.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new top-level comment (replies go through the same composer inside the thread).
  const post = async (v) => {
    await api.post(`${base}/comments`, { body: v.body, ...(kind === "ticket" ? { visibility: staff ? v.visibility : "CLIENT", mentionIds: v.mentionIds } : {}), attachmentIds: v.attachmentIds });
    await load(); onChanged?.();
  };

  // ---- the record's own files (not tied to a comment) ----
  const addOwnList = async (list) => {
    const selected = Array.from(list || []);
    if (!selected.length) return;
    setOwnUploading(true); setErr("");
    let uploaded = 0;
    try {
      for (const f of selected) {
        try { await uploadFile(f, target); uploaded += 1; }
        catch (er) { fail(uploadErrorText(er, f)); }
      }
      await load();
      if (uploaded) notify?.(`${uploaded} file${uploaded === 1 ? "" : "s"} uploaded`);
      onChanged?.();
    } finally { setOwnUploading(false); }
  };
  const addOwn = (e) => {
    const selected = Array.from(e.currentTarget.files || []);
    e.currentTarget.value = "";
    if (selected.length) addOwnList(selected);
  };
  const dropOwn = (e) => { e.preventDefault(); setDrag(false); if (canUpload && e.dataTransfer?.files?.length) addOwnList(e.dataTransfer.files); };

  useEffect(() => { // the header "Discussion" button asks for the composer
    if (!focusKey || !comments) return;
    const ta = composerRef.current?.querySelector("textarea");
    if (ta) { ta.scrollIntoView({ block: "nearest", behavior: "smooth" }); ta.focus({ preventScroll: true }); }
  }, [focusKey, !!comments]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!comments) return <p className="hint">Loading…</p>;
  // Who may delete a file or screenshot: whoever uploaded it, the person who created the ticket, a platform admin (the server checks again).
  const isAdmin = (me.roles || []).includes("PLATFORM_ADMIN");
  const mayDeleteFile = (f) => f.uploadedById === me.user?.id || (kind === "ticket" && !!requesterId && requesterId === me.user?.id) || isAdmin;
  const deleteFile = async (f) => { await api.delete(`/files/${f.id}`); await load(); onChanged?.(); };
  const delProp = (f) => (mayDeleteFile(f) ? { onDelete: deleteFile } : {});
  const inlineDeletable = (c) => c.authorId === me.user?.id || canModerate || isAdmin || (kind === "ticket" && !!requesterId && requesterId === me.user?.id);
  const nFiles = files.length + commentFiles.length;

  const people = [];
  for (const c of comments) if (c.author && !people.some((p) => p.id === c.author.id)) people.push(c.author);
  const strip = people.length > 0 && (
    <div className="disc-people" aria-label="People in this discussion">
      <small>{people.length} {people.length === 1 ? "person" : "people"} in this discussion</small>
      <div className="disc-avatars">{people.slice(0, 8).map((p) => <span key={p.id} title={p.name || p.email}><Avatar name={p.name || p.email} /></span>)}{people.length > 8 && <small>+{people.length - 8}</small>}</div>
    </div>
  );

  return (
    <div className="disc">
      <div className="seg disc-switch" role="tablist" aria-label="Comments or files">
        <button type="button" role="tab" aria-selected={view === "comments"} className={view === "comments" ? "on" : ""} onClick={() => setView("comments")}><MessageSquare size={15} /> Comments <em>{comments.length}</em></button>
        <button type="button" role="tab" aria-selected={view === "files"} className={view === "files" ? "on" : ""} onClick={() => setView("files")}><Files size={15} /> Files <em>{nFiles}</em></button>
      </div>

      {view === "comments" && (
        <>
          {strip}
          {canComment ? (
            <div ref={composerRef}>
              <CommentComposer mode="new" target={target} users={users} me={me} mentions={kind === "ticket"} withVisibility={kind === "ticket" && staff}
                hint={`Ctrl+Enter to send${kind === "task" ? " · only your team sees task comments" : ""}`} notify={notify} onSubmit={post} />
            </div>
          ) : <small className="hint">You can read comments but not post.</small>}
          <div className="disc-thread">
            {!comments.length ? <p className="disc-empty">No comments yet. Ask a question or leave an update.</p> : <small className="disc-sort">Newest first · reply to any comment to start a thread</small>}
            <CommentThread comments={comments} setComments={setComments} reload={load} base={base} kind={kind} target={target} me={me} users={users} staff={staff}
              canComment={canComment} canModerate={canModerate} delProp={delProp} inlineDeletable={inlineDeletable} notify={notify} onChanged={onChanged} />
          </div>
        </>
      )}

      {view === "files" && (
        <div className="disc-files">
          {canUpload && (
            <>
              <div className={`disc-drop${drag ? " over" : ""}`} role="button" tabIndex={0}
                aria-disabled={ownUploading} onClick={() => !ownUploading && ownPicker.current?.click()}
                onKeyDown={(e) => { if (!ownUploading && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); ownPicker.current?.click(); } }}
                onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={dropOwn}>
                <UploadCloud size={22} />
                <span><b>{ownUploading ? "Uploading…" : `Add files to this ${noun}`}</b><small>Click to choose, or drop files here</small></span>
              </div>
              <input ref={ownPicker} type="file" multiple accept={ACCEPT} onChange={addOwn} hidden />
              {err && <small className="hint file-err" role="alert">{err}</small>}
            </>
          )}
          <section className="disc-group">
            <h5>On the {noun} <em>{files.length}</em></h5>
            {files.length ? files.map((f) => <FileRow key={f.id} file={f} {...delProp(f)} sub={`Added ${fmtDate(f.createdAt)}`} />) : <p className="disc-empty">Nothing attached to the {noun} itself yet.</p>}
          </section>
          <section className="disc-group">
            <h5>Sent in comments <em>{commentFiles.length}</em></h5>
            {commentFiles.length ? commentFiles.map((f) => <FileRow key={f.id} file={f} {...delProp(f)} sub={`${f.by || "Someone"} · ${when(f.at)}`} />) : <p className="disc-empty">Files sent with a comment show up here.</p>}
          </section>
        </div>
      )}
    </div>
  );
}
