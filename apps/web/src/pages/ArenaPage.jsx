import { useCallback, useEffect, useState } from "react";
import { Flame, Trophy, Target, Users, Heart, Medal, TrendingUp, EyeOff, Lock, Snowflake, BarChart3, Gift } from "lucide-react";
import { api } from "../api";
import { can } from "../lib/rbac";
import * as realtime from "../lib/realtime";
import { useGame } from "../lib/gameStore";
import { XpBar } from "../components/game/GameWidget";
import GameIcon from "../components/game/GameIcon";
import Avatar from "../components/ui/Avatar";
import "../styles/game.css";

const ago = (d) => { const m = Math.max(1, Math.round((Date.now() - new Date(d)) / 60000)); return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
const err = (e, fallback) => e?.response?.data?.error || e?.response?.data?.message || fallback;

function Quests({ list, period }) {
  const rows = list.filter((q) => q.period === period);
  return (
    <div className="quest-list">
      {rows.map((q) => (
        <div key={q.id} className={"quest" + (q.done ? " done" : "")}>
          <span className="quest-ico"><GameIcon name={q.icon} /></span>
          <div className="quest-main"><b>{q.title}</b><small>{q.desc}</small><div className="xp-bar slim"><i style={{ width: `${(q.value / q.goal) * 100}%` }} /></div></div>
          <div className="quest-side"><span>{q.value}/{q.goal}</span><em>{q.done ? "Done ✓" : `+${q.xp} XP`}</em></div>
        </div>
      ))}
    </div>
  );
}

function Progress({ g, onToggleHidden }) {
  const have = g.badges.filter((b) => b.earnedAt), locked = g.badges.filter((b) => !b.earnedAt);
  return (
    <div className="arena-grid">
      <section className="panel hero-card">
        <div className="hero-level"><span className="lvl-badge big">{g.level}</span>
          <div><small>LEVEL {g.level}</small><h3>{g.title}</h3><p>{g.xp} XP total{g.ranks.week ? ` · #${g.ranks.week} this week` : ""}</p></div></div>
        <XpBar pct={g.pct} />
        <small className="muted">{g.span - g.into} XP to level {g.level + 1}</small>
        <div className="hero-stats">
          <div><Flame size={18} className={g.streak.current ? "hot" : ""} /><b>{g.streak.current}</b><small>day streak</small></div>
          <div><Trophy size={18} /><b>{g.streak.longest}</b><small>best streak</small></div>
          <div><Snowflake size={18} /><b>{g.streak.freezes}</b><small>streak freeze{g.streak.freezes === 1 ? "" : "s"}</small></div>
          <div><Medal size={18} /><b>{have.length}</b><small>badges</small></div>
        </div>
        <p className="hint">A streak freeze forgives one missed day automatically. You earn one for every full week.</p>
        <label className="switch-row"><input type="checkbox" checked={g.hideFromBoard} onChange={(e) => onToggleHidden(e.target.checked)} /><span><EyeOff size={14} /> Hide me from leaderboards and the wins feed</span></label>
      </section>

      <section className="panel">
        <div className="panel-head"><div><h3>Daily quests</h3><small>Reset every morning</small></div></div>
        <Quests list={g.quests} period="day" />
        <div className="panel-head sub"><div><h3>Weekly quests</h3><small>Reset on Monday</small></div></div>
        <Quests list={g.quests} period="week" />
      </section>

      <section className="panel wide">
        <div className="panel-head"><div><h3>Badges</h3><small>{have.length} of {g.badges.length} unlocked</small></div></div>
        <div className="badge-grid">
          {have.map((b) => <div key={b.key} className="badge on" title={b.desc}><span><GameIcon name={b.icon} size={22} /></span><b>{b.name}</b><small>{b.desc}</small></div>)}
          {locked.map((b) => <div key={b.key} className="badge" title={b.desc}><span><Lock size={18} /></span><b>{b.name}</b><small>{b.desc}</small><div className="xp-bar slim"><i style={{ width: `${(b.value / b.goal) * 100}%` }} /></div><em>{b.value}/{b.goal}</em></div>)}
        </div>
      </section>

      <section className="panel wide">
        <div className="panel-head"><div><h3>Recent XP</h3><small>How you earned your latest points</small></div></div>
        {!g.recent.length ? <p className="muted pad">Finish a task or leave a comment to earn your first XP.</p>
          : <ul className="xp-log">{g.recent.map((e) => <li key={e.id}><span className="xp-pts">+{e.points}</span><span>{e.label}</span><small>{ago(e.createdAt)}</small></li>)}</ul>}
      </section>
    </div>
  );
}

function Leaderboard({ teams }) {
  const [period, setPeriod] = useState("week");
  const [teamId, setTeamId] = useState("");
  const [d, setD] = useState(null);
  const load = useCallback(() => api.get("/gamification/leaderboard", { params: { period, teamId: teamId || undefined } }).then((r) => setD(r.data)).catch(() => setD({ entries: [], mostImproved: [] })), [period, teamId]);
  useEffect(() => { load(); return realtime.on("xp", () => load()); }, [load]);
  const top = (d?.entries || []).slice(0, 3), rest = (d?.entries || []).slice(3);
  const order = [top[1], top[0], top[2]].filter(Boolean);
  return (
    <div className="stack">
      <div className="lb-filters">
        <div className="seg">{[["week", "This week"], ["month", "This month"], ["all", "All time"]].map(([k, l]) => <button key={k} type="button" className={period === k ? "on" : ""} onClick={() => setPeriod(k)}>{l}</button>)}</div>
        <select value={teamId} onChange={(e) => setTeamId(e.target.value)} aria-label="Team filter"><option value="">Everyone</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
      </div>
      {!d ? <p className="muted pad">Loading…</p> : !d.entries.length ? <section className="panel"><p className="muted pad">No XP yet for this period. Be the first on the board!</p></section> : (
        <>
          <div className="podium">{order.map((e) => (
            <div key={e.userId} className={`pod p${e.rank}` + (e.isMe ? " me" : "")}><Avatar name={e.name} /><b>{e.name}{e.isMe ? " (you)" : ""}</b><small>Lv {e.level} · {e.title}</small><strong>{e.xp} XP</strong><span className="pod-rank">{e.rank === 1 ? "🥇" : e.rank === 2 ? "🥈" : "🥉"}</span></div>
          ))}</div>
          <div className="two-col">
            <section className="panel">
              <div className="panel-head"><div><h3>Ranking</h3><small>{d.totalParticipants} people on the board</small></div></div>
              <ol className="lb-list" start={4}>{rest.map((e) => (
                <li key={e.userId} className={e.isMe ? "me" : ""}><span className="lb-rank">{e.rank}</span><Avatar name={e.name} /><span className="lb-name"><b>{e.name}{e.isMe ? " (you)" : ""}</b><small>Lv {e.level} · {e.title}{e.streak > 1 ? ` · 🔥 ${e.streak}` : ""}</small></span><strong>{e.xp}</strong></li>
              ))}{!rest.length && <li className="muted">Only the podium so far.</li>}</ol>
              {d.me && d.me.rank > 3 && <p className="hint pad">You are #{d.me.rank} with {d.me.xp} XP.</p>}
            </section>
            <section className="panel">
              <div className="panel-head"><div><h3><TrendingUp size={16} /> Most improved</h3><small>Biggest jump against the previous period</small></div></div>
              {d.mostImproved?.length ? <ol className="lb-list">{d.mostImproved.map((e, i) => <li key={e.userId}><span className="lb-rank">{i + 1}</span><Avatar name={e.name} /><span className="lb-name"><b>{e.name}</b><small>{e.xp} XP this period</small></span><strong className="up">+{e.delta}</strong></li>)}</ol>
                : <p className="muted pad">{period === "all" ? "Switch to week or month to see who improved most." : "Not enough data yet."}</p>}
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function TeamWins({ me }) {
  const [goals, setGoals] = useState(null), [feed, setFeed] = useState(null), [people, setPeople] = useState([]);
  const [to, setTo] = useState(""), [msg, setMsg] = useState(""), [busy, setBusy] = useState(false), [note, setNote] = useState(null);
  const load = useCallback(() => {
    api.get("/gamification/team-goals").then((r) => setGoals(r.data)).catch(() => setGoals([]));
    api.get("/gamification/feed").then((r) => setFeed(r.data)).catch(() => setFeed([]));
  }, []);
  useEffect(() => { load(); api.get("/gamification/people").then((r) => setPeople(r.data)).catch(() => {}); return realtime.on("xp", load); }, [load]);
  const send = async (e) => {
    e.preventDefault();
    if (!to) return setNote({ bad: true, text: "Pick a teammate first." });
    setBusy(true); setNote(null);
    try { await api.post("/gamification/kudos", { toUserId: to, message: msg || undefined }); setNote({ text: "Kudos sent! You both earned XP." }); setMsg(""); setTo(""); load(); }
    catch (x) { setNote({ bad: true, text: err(x, "Could not send kudos.") }); }
    setBusy(false);
  };
  return (
    <div className="arena-grid">
      <section className="panel">
        <div className="panel-head"><div><h3><Users size={16} /> Team goals this week</h3><small>Tasks approved + tickets closed together</small></div></div>
        {!goals ? <p className="muted pad">Loading…</p> : !goals.length ? <p className="muted pad">Join a team to share a weekly goal.</p> : goals.map((t) => (
          <div className="goal" key={t.teamId}>
            <div className="goal-top"><b>{t.name}</b><span>{t.done} / {t.goal}</span></div>
            <div className="xp-bar"><i style={{ width: `${t.pct}%` }} /></div>
            <small>{t.tasks} tasks · {t.tickets} tickets · {t.members} members{t.pct >= 100 ? " · Goal reached 🎉" : ""}</small>
          </div>
        ))}
      </section>

      <section className="panel">
        <div className="panel-head"><div><h3><Heart size={16} /> Give kudos</h3><small>Recognise a teammate. They get +10 XP, you get +2 (3 a day).</small></div></div>
        <form className="kudos-form" onSubmit={send}>
          <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="Teammate"><option value="">— Choose a teammate —</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
          <input value={msg} onChange={(e) => setMsg(e.target.value)} maxLength={140} placeholder="What did they do well? (optional)" />
          <button className="primary" disabled={busy}><Gift size={16} /> {busy ? "Sending…" : "Send kudos"}</button>
          {note && <small className={note.bad ? "bad-text" : "ok-text"}>{note.text}</small>}
        </form>
      </section>

      <section className="panel wide">
        <div className="panel-head"><div><h3>Wins feed</h3><small>Approved work, closed tickets, badges and kudos across the team</small></div></div>
        {!feed ? <p className="muted pad">Loading…</p> : !feed.length ? <p className="muted pad">Wins will show up here as the team delivers.</p> : (
          <ul className="wins">{feed.map((w) => <li key={w.id}><Avatar name={w.user.name} /><span><b>{w.user.id === me?.user?.id ? "You" : w.user.name}</b> · {w.label}<small>{ago(w.createdAt)}</small></span><em>+{w.points}</em></li>)}</ul>
        )}
      </section>
    </div>
  );
}

function Adoption({ notify }) {
  const [d, setD] = useState(null), [who, setWho] = useState(""), [pts, setPts] = useState(20), [why, setWhy] = useState(""), [busy, setBusy] = useState(false);
  const load = useCallback(() => api.get("/gamification/admin/adoption").then((r) => setD(r.data)).catch(() => setD(false)), []);
  useEffect(() => { load(); }, [load]);
  const grant = async (e) => {
    e.preventDefault(); setBusy(true);
    try { await api.post("/gamification/admin/bonus", { userId: who, points: Number(pts), reason: why }); notify?.("Bonus XP sent"); setWhy(""); load(); }
    catch (x) { notify?.(err(x, "Could not send bonus XP"), "error"); }
    setBusy(false);
  };
  if (d === null) return <p className="muted pad">Loading…</p>;
  if (d === false) return <p className="muted pad">Could not load adoption data.</p>;
  return (
    <div className="stack">
      <div className="adopt-kpis">
        <div><b>{d.active7}/{d.staff}</b><small>active this week</small></div>
        <div><b>{d.staff ? Math.round((d.active7 / d.staff) * 100) : 0}%</b><small>weekly adoption</small></div>
        <div><b>{d.active30}/{d.staff}</b><small>active this month</small></div>
        <div><b>{d.xp7}</b><small>XP earned (7 days)</small></div>
      </div>
      <div className="two-col">
        <section className="panel">
          <div className="panel-head"><div><h3><BarChart3 size={16} /> Team activity</h3><small>Last 7 days</small></div></div>
          <table className="adopt-table"><thead><tr><th>Person</th><th>Lvl</th><th>XP 7d</th><th>XP 30d</th><th>Streak</th><th>Last active</th></tr></thead>
            <tbody>{d.people.map((p) => <tr key={p.userId} className={p.xp7 ? "" : "idle"}><td>{p.name}</td><td>{p.level}</td><td>{p.xp7}</td><td>{p.xp30}</td><td>{p.streak}</td><td>{p.lastActive ? ago(p.lastActive) : "—"}</td></tr>)}</tbody></table>
        </section>
        <div className="stack">
          <section className="panel">
            <div className="panel-head"><div><h3>What drives XP</h3><small>Last 7 days</small></div></div>
            <ul className="xp-log">{d.byAction.map((a) => <li key={a.action}><span className="xp-pts">{a.count}×</span><span>{a.label}</span><small>{a.xp} XP</small></li>)}{!d.byAction.length && <li className="muted">No activity yet.</li>}</ul>
          </section>
          <section className="panel">
            <div className="panel-head"><div><h3><Gift size={16} /> Reward someone</h3><small>Manual bonus XP for exceptional work</small></div></div>
            <form className="kudos-form" onSubmit={grant}>
              <select value={who} onChange={(e) => setWho(e.target.value)} required><option value="">— Choose a person —</option>{d.people.map((p) => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select>
              <input type="number" min={1} max={200} value={pts} onChange={(e) => setPts(e.target.value)} aria-label="Points" />
              <input value={why} onChange={(e) => setWhy(e.target.value)} minLength={3} maxLength={100} placeholder="Reason (they will see it)" required />
              <button className="primary" disabled={busy || !who}>{busy ? "Sending…" : "Give bonus XP"}</button>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}

export default function ArenaPage({ me, teams = [], notify }) {
  const g = useGame();
  const [tab, setTab] = useState("me");
  const isAdmin = can(me, "admin.view");
  const toggleHidden = async (hideFromBoard) => { try { await api.patch("/gamification/settings", { hideFromBoard }); notify?.(hideFromBoard ? "You are hidden from leaderboards" : "You are back on the leaderboards"); realtime.emit("xp", {}); } catch { notify?.("Could not save", "error"); } };
  const tabs = [["me", "My progress", Target], ["board", "Leaderboard", Trophy], ["team", "Team & wins", Users], ...(isAdmin ? [["adopt", "Adoption", BarChart3]] : [])];
  return (
    <div className="stack arena">
      <div className="tabs">{tabs.map(([k, l, I]) => <button key={k} type="button" className={tab === k ? "on" : ""} onClick={() => setTab(k)}><I size={15} /> {l}</button>)}</div>
      {tab === "me" && (g ? <Progress g={g} onToggleHidden={toggleHidden} /> : <p className="muted pad">Loading your progress…</p>)}
      {tab === "board" && <Leaderboard teams={teams} />}
      {tab === "team" && <TeamWins me={me} />}
      {tab === "adopt" && isAdmin && <Adoption notify={notify} />}
    </div>
  );
}
