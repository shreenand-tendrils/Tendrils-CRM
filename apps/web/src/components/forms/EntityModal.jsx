import { useState, useEffect, Fragment } from "react";
import { api } from "../../api";
import { X, ShieldCheck, Info, Paperclip } from "lucide-react";
import PeoplePicker from "../ui/PeoplePicker";
import { can } from "../../lib/rbac";
import { peopleOfTeams } from "../../lib/teams";
import { clipboardFiles, isImage } from "../../lib/paste";
import TeamMultiSelect from "../ui/TeamMultiSelect";
import "../../styles/modal-single.css";

// field = [name, label, type, required, visible(me)]
const configs = {
  ticket: { title: "Create a ticket", fields: [
    ["title", "Ticket title", "text", true], ["description", "Description", "textarea"],
    ["organizationId", "Client workspace", "clients", true, (me) => me.isInternal], ["projectId", "Project", "projects"],
    ["teamId", "Team (choose first)", "teams", false, (me) => me.isInternal],
    ["teamIds", "Also share with other teams", "teamsMulti", false, (me) => can(me, "ticket.triage") || can(me, "ticket.route") || can(me, "work.cross_team")],
    ["assigneeId", "Assignee (from the selected team(s))", "teamAssignees", false, (me) => can(me, "ticket.triage") || can(me, "ticket.route") || can(me, "work.cross_team")],
    ["collaboratorIds", "Collaborators (optional — anyone from the selected team(s))", "teamPeople", false, (me) => can(me, "ticket.triage") || can(me, "ticket.route") || can(me, "work.cross_team")],
    ["teamId", "Owning team (choose first)", "requestTeam", true, (me) => !me.isInternal],
    ["teamIds", "Also share with other teams", "teamsMulti", false, (me) => !me.isInternal],
    ["collaboratorIds", "Collaborators (optional — people from the selected team(s))", "clientCollab", false, (me) => !me.isInternal],
    ["priority", "Priority", "priority"], ["visibility", "Visibility", "visibility", false, (me) => me.isInternal], ["dueDate", "Due date", "date"],
  ] },
  task: { title: "Create a task", fields: [
    ["title", "Task title", "text", true], ["description", "Description", "textarea"],
    ["organizationId", "Client workspace", "clients", true], ["projectId", "Project", "projects"], ["ticketId", "Related ticket", "tickets"],
    ["parentId", "Parent task (optional subtask)", "parentTasks"],
    ["teamId", "Team (choose first)", "teams", false, (me) => me.isInternal],
    ["teamIds", "Also share task with other teams", "teamsMulti", false, (me) => can(me, "task.assign") || can(me, "work.cross_team")],
    ["assigneeIds", "Assignees (from the selected team(s))", "teamPeople", false, (me) => can(me, "task.assign") || can(me, "work.cross_team")],
    ["priority", "Priority", "priority"], ["dueDate", "Due date", "date"],
  ] },
  project: { title: "Create a project", fields: [
    ["name", "Project name", "text", true], ["description", "Description", "textarea"], ["organizationId", "Client workspace", "clients", true],
    ["status", "Status", "projectStatus"], ["teamIds", "Teams working on it (choose first)", "projectTeams"], ["memberIds", "Members from those teams (you are added as lead)", "projectPeople"], ["startDate", "Start date", "date"], ["dueDate", "Due date", "date"],
  ] },
  projectRequest: { title: "Request a project", fields: [
    ["name", "Project name", "text", true], ["description", "What do you need?", "textarea"], ["organizationId", "Your company", "clients", true, (me) => me.isInternal],
    ["teamIds", "Which team(s) should work on it? (leave empty to let Tendrils decide)", "requestTeams"], ["startDate", "Preferred start", "date"], ["dueDate", "Needed by", "date"],
  ] },
  client: { title: "Add client workspace", fields: [["name", "Client name", "text", true], ["slug", "Workspace slug (lowercase, dashes)", "text", true]] },
};
// Mirrors the API upload rules (apps/api/src/routes/files.routes.js) so people get a clear message before saving.
const MAX_MB = 15;
const MAX_BYTES = MAX_MB * 1024 * 1024;
const ALLOWED_TYPE = /^(image\/(jpeg|png|gif|webp)|application\/pdf|text\/(plain|csv)|application\/zip|application\/vnd\.|application\/msword)/i;
const SELECTS = ["requestTeam", "clients", "projects", "tickets", "users", "priority", "visibility", "projectStatus", "teams", "parentTasks", "teamAssignees"];

function optionsFor(type, data, orgId, teamIds = []) {
  const inOrg = (o) => !orgId || o.organizationId === orgId || o.organization?.id === orgId;
  const map = {
    clients: (data.organizations || []).filter((o) => o.type === "CLIENT").map((o) => [o.id, o.name]),
    projects: (data.projects || []).filter(inOrg).map((o) => [o.id, o.name]),
    tickets: (data.tickets || []).filter(inOrg).map((o) => [o.id, `${o.key} · ${o.title}`]),
    users: (data.users || []).map((o) => [o.id, o.name || o.email]),
    requestTeam: (data.requestableTeams || []).map((o) => [o.id, o.name]),
    teamAssignees: peopleOfTeams(data.teams, teamIds).map((p) => [p.id, p.label]),
    teams: (data.teams || []).filter((team) => can(data.me, "ticket.triage") || can(data.me, "ticket.route") || can(data.me, "task.assign") || can(data.me, "work.cross_team") || team.members?.some((m) => m.membership?.user?.id === data.me.user?.id)).map((o) => [o.id, o.name]),
    parentTasks: (data.tasks || []).filter((task) => !task.autoCreated && (!orgId || task.organizationId === orgId)).map((o) => [o.id, o.title]),
    priority: [["LOW", "Low"], ["MEDIUM", "Medium"], ["HIGH", "High"], ["URGENT", "Urgent"]],
    visibility: [["CLIENT", "Client visible"], ["INTERNAL", "Internal only"]],
    projectStatus: [["ACTIVE", "Active"], ["PLANNING", "Planning"], ["ON_HOLD", "On hold"], ["COMPLETED", "Completed"]],
  };
  return [["", "— Select —"], ...(map[type] || [])];
}

/** For clients: names of the people in the teams they picked (no emails), loaded from the client-safe endpoint. */
function ClientCollaborators({ name, teamIds }) {
  const [users, setUsers] = useState(null);
  useEffect(() => {
    let live = true;
    api.get("/teams/requestable/people", { params: { teamIds: teamIds.join(",") } }).then((r) => live && setUsers(r.data)).catch(() => live && setUsers([]));
    return () => { live = false; };
  }, [teamIds.join("|")]); // eslint-disable-line react-hooks/exhaustive-deps
  if (users === null) return <small className="hint">Loading people…</small>;
  return <PeoplePicker name={name} users={users} />;
}

export default function EntityModal({ kind, data, onClose, onSubmit, saving, initial = null }) {
  const [orgId, setOrgId] = useState(initial?.organizationId || "");
  const [teamId, setTeamId] = useState(initial?.teamId || "");
  const [sharedIds, setSharedIds] = useState([]);
  const [projTeams, setProjTeams] = useState([]);
  const [pasted, setPasted] = useState([]); // images pasted into the description, attached right after saving
  const [attached, setAttached] = useState([]); // files picked with "Attach files", uploaded right after saving
  const [fileErr, setFileErr] = useState("");
  const canPaste = ["ticket", "task", "project", "projectRequest"].includes(kind);
  const addFiles = (list) => {
    const ok = [], bad = [];
    for (const f of Array.from(list || [])) {
      if (f.size > MAX_BYTES) bad.push(`${f.name} is over ${MAX_MB} MB`);
      else if (!ALLOWED_TYPE.test(f.type || "")) bad.push(`${f.name}: this file type is not supported`);
      else if (!attached.some((a) => a.name === f.name && a.size === f.size)) ok.push(f);
    }
    setAttached((cur) => [...cur, ...ok]);
    setFileErr(bad.join(" · "));
  };
  const config = configs[kind];
  const me = data.me;
  if (!config) return null;
  const pickedTeams = [teamId, ...sharedIds.filter((id) => id !== teamId)].filter(Boolean); // owner + shared teams
  const fields = config.fields.filter(([, , , , visible]) => !visible || visible(me));

  const submit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    if (kind === "ticket" && !me.isInternal && !fd.get("teamId")) {
      window.alert("Choose the owning team so the ticket reaches the right team queue.");
      return;
    }
    const payload = {};
    for (const [name, , type] of fields) {
      const v = ["people", "teamsMulti", "teamPeople", "clientCollab", "requestTeams", "projectTeams", "projectPeople"].includes(type) ? fd.getAll(name) : fd.get(name);
      if (Array.isArray(v) ? v.length : v !== "" && v != null) payload[name] = v;
    }
    if (!me.isInternal && ["ticket", "projectRequest"].includes(kind)) {
      const clientWorkspace = (me.memberships || []).find((m) => m.organization?.type === "CLIENT")?.organization?.id;
      if (clientWorkspace) payload.organizationId = clientWorkspace;
    }
    if (canPaste && attached.length) payload.__files = attached.map((file) => ({ file, marker: null })); // plain attachments (not inline)
    if (canPaste && pasted.length) {
      payload.__files = [...(payload.__files || []), ...pasted];
      // images that are still in the list show inside the description after saving (the text box itself stays clean)
      const marks = pasted.filter((p) => p.marker).map((p) => `[[img:${p.marker}]]`);
      if (marks.length) payload.description = `${payload.description || ""}${payload.description ? "\n" : ""}${marks.join("\n")}`;
    }
    onSubmit(kind, payload);
  };

  const attachBlock = canPaste && (
            <div className="field wide">
              <label htmlFor="f-attach">Attach files <small className="hint">(optional · up to {MAX_MB} MB each)</small></label>
              <label className="upload" htmlFor="f-attach"><Paperclip size={18} /><span>Choose files to attach (images, PDF, documents, ZIP)</span>
                <input id="f-attach" type="file" multiple onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
              </label>
              {attached.length > 0 && <div className="chips">{attached.map((f) => <i className="chip-link" key={`${f.name}-${f.size}`}><Paperclip size={12} /> {f.name} <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setAttached((cur) => cur.filter((x) => x !== f))}>×</button></i>)}</div>}
              {fileErr && <small className="hint" style={{ color: "#c2304f" }}>{fileErr}</small>}
            </div>
          );

  return (
    <div className="overlay">
      <form className="modal modal-single" onSubmit={submit} role="dialog" aria-label={config.title}>
        <div className="modal-head">
          <span><small>WORKSPACE</small><h2>{config.title}</h2></span>
          <button type="button" onClick={onClose} aria-label="Close"><X /></button>
        </div>
        <div className="modal-body">
          {initial?.ticketId && <p className="hint"><Info size={13} style={{ verticalAlign: -2 }} /> Linked to {(data.tickets || []).find((t) => t.id === initial.ticketId)?.key || "the ticket"}. You can send it to another team below; it keeps the ticket’s route.</p>}
          {initial?.parentId && <p className="hint"><Info size={13} style={{ verticalAlign: -2 }} /> Subtask of {(data.tasks || []).find((t) => t.id === initial.parentId)?.title || "the parent task"}.</p>}
          {fields.map(([name, label, type, required]) => (
            <Fragment key={name}>
            <div className={"field" + (["title", "name", "description", "teamPeople", "clientCollab", "projectPeople", "projectTeams", "requestTeams"].includes(type === "text" || type === "textarea" ? name : type) ? " wide" : "")}>
              <label htmlFor={`f-${name}`}>{label}{required && <i> *</i>}</label>
              {type === "textarea" ? <>
                    <textarea id={`f-${name}`} name={name} defaultValue={initial?.[name]}
                      onPaste={canPaste && name === "description" ? (e) => { const files = clipboardFiles(e); if (!files.length) return; e.preventDefault(); const marks = []; const added = files.map((f, i) => { if (!isImage(f)) return { file: f, marker: null, preview: null }; const marker = `pending-${Date.now().toString(36)}${i}`; marks.push(marker); return { file: f, marker, preview: URL.createObjectURL(f) }; }); setPasted((cur) => [...cur, ...added]); } : undefined} />
                    {canPaste && name === "description" && (pasted.length
                      ? <div className="chips">{pasted.map((p) => <i className="chip-link" key={p.file.name}>{p.preview && <img src={p.preview} alt="Pasted screenshot preview" style={{ display: "block", maxWidth: 220, maxHeight: 140, objectFit: "contain", borderRadius: 8, marginTop: 6 }} />} {p.file.name} <button type="button" aria-label={`Remove ${p.file.name}`} onClick={() => { if (p.preview) URL.revokeObjectURL(p.preview); setPasted((cur) => cur.filter((x) => x !== p)); }}>×</button></i>)}<small className="hint">Images show inside the text once saved. Click × to drop one.</small></div>
                      : <small className="hint">Tip: paste a screenshot here with Ctrl+V. It appears inside the description when you save.</small>)}
                  </>
                : type === "people" ? <PeoplePicker name={name} users={data.users} />
                : type === "teamPeople" ? (teamId
                    ? <PeoplePicker key={pickedTeams.join("|")} name={name} users={peopleOfTeams(data.teams, pickedTeams).map((p) => ({ id: p.id, name: p.label }))} />
                    : <small className="hint">Select a team first, then pick people from it.</small>)
                : type === "clientCollab" ? (pickedTeams.length ? <ClientCollaborators key={pickedTeams.join("|")} name={name} teamIds={pickedTeams} /> : <small className="hint">Select the owning team first, then pick collaborators from it.</small>)
                : type === "projectTeams" ? <TeamMultiSelect id={`f-${name}`} name={name} teams={data.teams || []} value={projTeams} onChange={setProjTeams} label="Pick team(s)" />
                : type === "projectPeople" ? (projTeams.length
                    ? <PeoplePicker key={projTeams.join("|")} name={name} users={peopleOfTeams(data.teams, projTeams).map((p) => ({ id: p.id, name: p.label }))} />
                    : <small className="hint">Select the team(s) first, then pick members from them.</small>)
                : type === "requestTeams" ? <TeamMultiSelect id={`f-${name}`} name={name} teams={(me.isInternal ? data.teams : data.requestableTeams) || []} defaultValue={[]} label="Pick team(s)" />
                : type === "teamsMulti" ? <><TeamMultiSelect id={`f-${name}`} name={name} teams={me.isInternal ? optionsFor("teams", data, orgId).filter(([v]) => v).map(([id, tname]) => ({ id, name: tname })) : (data.requestableTeams || [])} value={sharedIds} onChange={setSharedIds} lockedId={teamId} disabled={!teamId} label={label} />{!teamId && <small className="hint">Choose the team first.</small>}</>
                : SELECTS.includes(type) ? (
                  <select id={`f-${name}`} name={name} required={required} defaultValue={initial?.[name] ?? ""} disabled={type === "teamAssignees" && !teamId}
                    onChange={name === "organizationId" ? (e) => setOrgId(e.target.value) : name === "teamId" ? (e) => setTeamId(e.target.value) : undefined}>
                    {type === "teamAssignees"
                      ? [[ "", teamId ? "— Unassigned —" : "Select a team first" ], ...optionsFor(type, data, orgId, pickedTeams).filter(([v]) => v)].map(([v, l]) => <option value={v} key={v}>{l}</option>)
                      : optionsFor(type, data, orgId, pickedTeams).map(([v, l]) => <option value={v} key={v}>{l}</option>)}
                  </select>
                ) : <input id={`f-${name}`} name={name} type={type} required={required} defaultValue={initial?.[name]} min={type === "date" && name === "dueDate" && !(initial?.[name] && String(initial[name]).slice(0, 10) < new Date().toISOString().slice(0, 10)) ? new Date().toISOString().slice(0, 10) : undefined} onInput={type === "date" && name === "dueDate" ? (e) => { const v = e.target.value, t = new Date().toISOString().slice(0, 10); e.target.setCustomValidity(v && v < t && v !== String(initial?.[name] || "").slice(0, 10) ? "Due date cannot be in the past" : ""); } : undefined} />}
              {name === "assigneeId" && <span className="hint"><Info size={13} style={{ verticalAlign: -2 }} /> A task is created for the assignee automatically.</span>}
            </div>
            {name === "description" && attachBlock}
            </Fragment>
          ))}
          {!fields.some(([n]) => n === "description") && attachBlock}
          {kind === "task" && !can(me, "task.assign") && !can(me, "work.cross_team") && <p className="hint"><Info size={13} style={{ verticalAlign: -2 }} /> Tasks you create are assigned to you. Ask a Platform admin to assign others.</p>}
        </div>
        <div className="modal-foot">
          <small><ShieldCheck size={14} /> Recorded in the activity log</small>
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={saving}>{saving ? "Saving…" : "Create"}</button>
        </div>
      </form>
    </div>
  );
}
