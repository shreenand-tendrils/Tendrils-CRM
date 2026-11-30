import { useCallback, useEffect, useMemo, useState } from "react";
import { Flame, Trophy, Target, Users, Heart, Medal, TrendingUp, EyeOff, Lock, Snowflake, BarChart3, Gift, Zap, LayoutGrid, Crown } from "lucide-react";
import { api } from "../api";
import { can } from "../lib/rbac";
import * as realtime from "../lib/realtime";
import { useGame } from "../lib/gameStore";
import GameIcon from "../components/game/GameIcon";
import Avatar from "../components/ui/Avatar";
import "../styles/arena.css";

const err = (e, fallback) => e?.response?.data?.error || fallback;
const ago = (d) => { const m = Math.max(1, Math.round((Date.now() - new Date(d)) / 60000)); return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
const wd = (day, long) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: long ? "long" : "short", timeZone: "UTC" });
const TITLES = [[1, "Rookie"], [3, "Contributor"], [5, "Pro"], [8, "Expert"], [12, "Master"], [18, "Legend"]];
const titleOf = (n) => [...TITLES].reverse().find(([from]) => n >= from)[1];
const startOf = (n) => 60 * (n - 1) ** 2 + 190 * (n - 1);
const WIN_ICON = { TASK_DONE: "✅", TICKET_CLOSED: "🎫", BADGE: "🏅", STREAK: "🔥", KUDOS_RECEIVED: "💜" };

function Ring({ pct, level }) {
  const C = 2 * Math.PI * 60;
  return (
    <div className="ar-ring">
      <svg viewBox="0 0 136 136" aria-hidden="true">
        <defs><linearGradient id="arGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#ffd166" /><stop offset="1" stopColor="#ff8a00" /></linearGradient></defs>
        <circle className="trk" cx="68" cy="68" r="60" />
        <circle className="bar" cx="68" cy="68" r="60" strokeDasharray={C} strokeDashoffset={C * (1 - pct / 100)} />
      </svg>
      <div className="ar-ring-in"><small>LEVEL</small><b>{level}</b></div>
    </div>
  );
}

function QuestRing({ q }) {
  const C = 2 * Math.PI * 20;
  return (
    <div className="ar-q-ring">
      <svg viewBox="0 0 46 46" aria-hidden="true"><circle className="trk" cx="23" cy="23" r="20" /><circle className="bar" cx="23" cy="23" r="20" strokeDasharray={C} strokeDashoffset={C * (1 - q.value / q.goal)} /></svg>
      <span><GameIcon name={q.icon} size={18} /></span>
    </div>
  );
}

function Quests({ list, period }) {
  return (
    <div className="ar-quests">
      {list.filter((q) => q.period === period).map((q) => (
        <div key={q.id} className={"ar-q" + (q.done ? " done" : "")}>
          <QuestRing q={q} />
          <div className="ar-q-main"><b>{q.title}</b><small>{q.desc}</small></div>
          <div className="ar-q-side"><span>{q.value}/{q.goal}</span><em>{q.done ? "Done ✓" : `+${q.xp} XP`}</em></div>
        </div>
      ))}
    </div>
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function Heat({ activity }) {
  const h = useMemo(() => {
    const max = Math.max(1, ...activity.map((d) => d.xp));
    const pad = (new Date(`${activity[0].day}T12:00:00Z`).getUTCDay() + 6) % 7;
    const cells = [...Array(pad).fill(null), ...activity.map((d) => ({ ...d, l: d.xp ? Math.min(4, Math.ceil((d.xp / max) * 4)) : 0 }))];
    while (cells.length % 7) cells.push(null);
    const weeks = cells.length / 7;
    const months = [];
    let prev = -1;
    for (let w = 0; w < weeks; w++) {
      const first = cells.slice(w * 7, w * 7 + 7).find(Boolean);
      const m = first ? Number(first.day.slice(5, 7)) - 1 : prev;
      if (m !== prev && first) { months.push({ w, label: MONTHS[m] }); prev = m; }
    }
    const active = activity.filter((d) => d.xp > 0), best = active.reduce((a, d) => (d.xp > (a?.xp || 0) ? d : a), null);
    return { cells, weeks, months, activeDays: active.length, total: activity.reduce((a, d) => a + d.xp, 0), best, today: activity[activity.length - 1].day };
  }, [activity]);
  return (
    <>
      <div className="ar-heat-stats">
        <div><b>{h.activeDays}</b><small>active days</small></div>
        <div><b>{h.total}</b><small>XP earned</small></div>
        <div><b>{h.best ? h.best.xp : 0}</b><small>best day{h.best ? ` · ${h.best.day}` : ""}</small></div>
      </div>
      <div className="ar-heat-wrap">
        <div className="ar-heat" style={{ gridTemplateColumns: `34px repeat(${h.weeks}, minmax(0, 1fr))` }}>
          {h.months.map((m) => <span key={m.w} className="mo" style={{ gridColumn: m.w + 2, gridRow: 1 }}>{m.label}</span>)}
          {["Mon", "", "Wed", "", "Fri", "", "Sun"].map((l, r) => <span key={r} className="wd" style={{ gridColumn: 1, gridRow: r + 2 }}>{l}</span>)}
          {h.cells.map((c, i) => c && <i key={c.day} className={(c.l ? `l${c.l}` : "") + (c.day === h.today ? " now" : "")} style={{ gridColumn: Math.floor(i / 7) + 2, gridRow: (i % 7) + 2 }} title={`${wd(c.day, true)} ${c.day}: ${c.xp} XP`} />)}
        </div>
      </div>
      <div className="ar-legend">Less <i /><i className="l1" /><i className="l2" /><i className="l3" /><i className="l4" /> More</div>
    </>
  );
}

function WeekBars({ activity, today }) {
  const days = activity.slice(-7), max = Math.max(1, ...days.map((d) => d.xp));
  return (
    <div className="ar-week">
      {days.map((d) => (
        <div key={d.day} title={`${wd(d.day, true)}: ${d.xp} XP`}>
          <b>{d.xp || ""}</b>
          <span className={"col" + (d.xp ? "" : " zero")} style={{ height: d.xp ? `${Math.max(8, (d.xp / max) * 78)}px` : "4px" }} />
          <span className={d.day === today ? "tdy" : ""}>{wd(d.day)}</span>
        </div>
      ))}
    </div>
  );
}

function Hero({ g, me }) {
  const first = (me?.user?.name || "").split(" ")[0] || "there";
  const last7 = g.activity.slice(-7), todayKey = g.activity[g.activity.length - 1]?.day;
  return (
    <section className="ar-hero">
      <Ring pct={g.pct} level={g.level} />
      <div className="ar-hero-main">
        <small className="k">{g.title.toUpperCase()}</small>
        <h2>Keep climbing, {first}</h2>
        <p>{g.span - g.into} XP to level {g.level + 1} · {g.xp} XP total</p>
        <div className="ar-chips">
          <div className="ar-chip"><Zap size={20} className="fl" /><span><b>{g.weekXp}</b><small>XP this week</small></span></div>
          <div className="ar-chip"><Trophy size={20} className="fl" /><span><b>{g.ranks.week ? `#${g.ranks.week}` : "—"}</b><small>weekly rank</small></span></div>
          <div className="ar-chip"><Flame size={20} className="fl" /><span><b>{g.streak.current}</b><small>day streak</small></span></div>
          <div className="ar-chip"><Medal size={20} className="fl" /><span><b>{g.badges.filter((b) => b.earnedAt).length}/{g.badges.length}</b><small>badges</small></span></div>
        </div>
      </div>
      <div className="ar-hero-side">
        <small>LAST 7 DAYS</small>
        <div className="ar-dots">{last7.map((d) => <i key={d.day} className={(d.xp ? "on " : "") + (d.day === todayKey ? "today" : "")} title={`${wd(d.day, true)}: ${d.xp} XP`}>{wd(d.day)[0]}</i>)}</div>
        <b>{g.streak.activeToday ? "Streak safe today ✓" : "Do one thing to keep it"}</b>
      </div>
    </section>
  );
}

function Overview({ g, setTab, onToggleHidden }) {
  const near = g.badges.filter((b) => !b.earnedAt && b.value > 0).sort((a, b) => b.value / b.goal - a.value / a.goal).slice(0, 3);
  const road = Array.from({ length: 6 }, (_, i) => Math.max(1, g.level - 1) + i).filter((n, i, a) => a.indexOf(n) === i);
  const todayKey = g.activity[g.activity.length - 1]?.day;
  return (
    <div className="ar-stack">
    <div className="ar-cols">
      <div className="ar-stack">
        <section className="ar-card">
          <header><div><h3><Target size={17} /> Today’s quests</h3><small className="ar-sub">Reset every morning</small></div><button className="ghost" type="button" onClick={() => setTab("quests")}>All quests</button></header>
          <Quests list={g.quests} period="day" />
        </section>
        {!!near.length && (
          <section className="ar-card">
            <header><div><h3><Medal size={17} /> Almost there</h3><small className="ar-sub">Badges you are closest to unlocking</small></div></header>
            <div className="ar-near">{near.map((b) => (
              <div key={b.key} className="ar-near-item"><span className="ic"><GameIcon name={b.icon} /></span><b>{b.name}</b><small>{b.desc}</small><div className="ar-bar"><i style={{ width: `${(b.value / b.goal) * 100}%` }} /></div><em>{b.value} / {b.goal}</em></div>
            ))}</div>
          </section>
        )}
        <section className="ar-card">
          <header><div><h3><BarChart3 size={17} /> This week</h3><small className="ar-sub">XP per day</small></div><b>{g.weekXp} XP</b></header>
          <WeekBars activity={g.activity} today={todayKey} />
        </section>
      </div>
      <div className="ar-stack">
        <section className="ar-card ar-rank">
          <header><div><h3><Crown size={17} /> Your standing</h3></div></header>
          <div className="big">{g.ranks.week ? `#${g.ranks.week}` : "—"}</div>
          <p>this week{g.ranks.of ? ` of ${g.ranks.of}` : ""}{g.ranks.all ? ` · #${g.ranks.all} all time` : ""}</p>
          <button className="secondary" type="button" style={{ marginTop: 14 }} onClick={() => setTab("board")}><Trophy size={15} /> Open leaderboard</button>
        </section>
        <section className="ar-card">
          <header><div><h3><TrendingUp size={17} /> Level roadmap</h3><small className="ar-sub">Streak freezes: {g.streak.freezes} <Snowflake size={11} style={{ verticalAlign: "-1px" }} /> (one per full week)</small></div></header>
          <ul className="ar-road">{road.map((n) => (
            <li key={n} className={n < g.level ? "past" : n === g.level ? "now" : ""}><span className="n">{n}</span><span><b>{titleOf(n)}{n === g.level ? " · you are here" : ""}</b><small>{startOf(n)} XP</small></span></li>
          ))}</ul>
        </section>
        <section className="ar-card">
          <header><div><h3><Zap size={17} /> Recent XP</h3></div></header>
          {!g.recent.length ? <p className="ar-empty">Finish a task or leave a comment to earn your first XP.</p>
            : <ul className="ar-log">{g.recent.slice(0, 8).map((e) => <li key={e.id}><span className="pts">+{e.points}</span><span className="lbl">{e.label}</span><small>{ago(e.createdAt)}</small></li>)}</ul>}
        </section>
        <label className="ar-switch"><input type="checkbox" checked={g.hideFromBoard} onChange={(e) => onToggleHidden(e.target.checked)} /><span><EyeOff size={14} /> Hide me from leaderboards and the wins feed</span></label>
      </div>
    </div>
    <section className="ar-card">
      <header><div><h3><LayoutGrid size={17} /> Last 26 weeks</h3><small className="ar-sub">Every square is a day. Darker means more XP.</small></div></header>
      <Heat activity={g.activity} />
    </section>
    </div>
  );
}

function QuestsBadges({ g }) {
  const have = g.badges.filter((b) => b.earnedAt), locked = g.badges.filter((b) => !b.earnedAt);
  return (
    <div className="ar-stack">
      <div className="ar-grid2">
        <section className="ar-card"><header><div><h3><Target size={17} /> Daily quests</h3><small className="ar-sub">Reset every morning</small></div></header><Quests list={g.quests} period="day" /></section>
        <section className="ar-card"><header><div><h3><Target size={17} /> Weekly quests</h3><small className="ar-sub">Reset on Monday</small></div></header><Quests list={g.quests} period="week" /></section>
      </div>
      <section className="ar-card">
        <header><div><h3><Medal size={17} /> Badge collection</h3><small className="ar-sub">{have.length} of {g.badges.length} unlocked · each badge pays +20 XP</small></div></header>
        <div className="ar-badges">
          {have.map((b) => <div key={b.key} className="ar-badge on" title={b.desc}><span className="ic"><GameIcon name={b.icon} size={24} /></span><b>{b.name}</b><small>{b.desc}</small></div>)}
          {locked.map((b) => <div key={b.key} className="ar-badge" title={b.desc}><span className="ic"><Lock size={18} /></span><b>{b.name}</b><small>{b.desc}</small><div className="ar-bar brand"><i style={{ width: `${(b.value / b.goal) * 100}%` }} /></div><em>{b.value} / {b.goal}</em></div>)}
        </div>
      </section>
    </div>
  );
}

const Period = ({ value, onChange }) => <div className="ar-seg">{[["week", "This week"], ["month", "This month"], ["all", "All time"]].map(([k, l]) => <button key={k} type="button" className={value === k ? "on" : ""} onClick={() => onChange(k)}>{l}</button>)}</div>;

function Board({ teams }) {
  const [period, setPeriod] = useState("week"), [teamId, setTeamId] = useState(""), [d, setD] = useState(null);
  const load = useCallback(() => api.get("/gamification/leaderboard", { params: { period, teamId: teamId || undefined } }).then((r) => setD(r.data)).catch(() => setD({ entries: [], mostImproved: [], totalParticipants: 0 })), [period, teamId]);
  useEffect(() => { load(); return realtime.on("xp", load); }, [load]);
  const top = (d?.entries || []).slice(0, 3), rest = (d?.entries || []).slice(3), max = Math.max(1, ...(d?.entries || []).map((e) => e.xp));
  const order = [top[1], top[0], top[2]].filter(Boolean);
  return (
    <div className="ar-stack">
      <div className="ar-filters"><Period value={period} onChange={setPeriod} /><select value={teamId} onChange={(e) => setTeamId(e.target.value)} aria-label="Team filter"><option value="">Everyone</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
      {!d ? <p className="ar-empty">Loading…</p> : !d.entries.length ? <section className="ar-card"><p className="ar-empty">No XP yet for this period. Be the first on the board!</p></section> : (
        <>
          <div className="ar-podium">{order.map((e) => (
            <div key={e.userId} className={`ar-pod p${e.rank}` + (e.isMe ? " me" : "")}><span className="medal">{["🥇", "🥈", "🥉"][e.rank - 1]}</span><Avatar name={e.name} /><b>{e.name}{e.isMe ? " (you)" : ""}</b><small>Lv {e.level} · {e.title}</small><strong>{e.xp} XP</strong></div>
          ))}</div>
          <div className="ar-grid2">
            <section className="ar-card">
              <header><div><h3>Ranking</h3><small className="ar-sub">{d.totalParticipants} on the board{d.me && d.me.rank > 3 ? ` · you are #${d.me.rank}` : ""}</small></div></header>
              <ol className="ar-list" start={4}>{rest.map((e) => (
                <li key={e.userId} className={"ar-row" + (e.isMe ? " me" : "")}><span className="rk">{e.rank}</span><Avatar name={e.name} /><span className="nm"><b>{e.name}{e.isMe ? " (you)" : ""}</b><small>Lv {e.level} · {e.title}{e.streak > 1 ? ` · 🔥 ${e.streak}` : ""}</small><span className="ar-bar brand"><i style={{ width: `${(e.xp / max) * 100}%` }} /></span></span><strong>{e.xp}</strong></li>
              ))}{!rest.length && <li className="ar-empty">Only the podium so far.</li>}</ol>
            </section>
            <section className="ar-card">
              <header><div><h3><TrendingUp size={17} /> Most improved</h3><small className="ar-sub">Biggest jump against the previous period</small></div></header>
              {d.mostImproved?.length ? <ol className="ar-list">{d.mostImproved.map((e, i) => <li key={e.userId} className="ar-row"><span className="rk">{i + 1}</span><Avatar name={e.name} /><span className="nm"><b>{e.name}</b><small>{e.xp} XP this period</small></span><strong className="up">+{e.delta}</strong></li>)}</ol>
                : <p className="ar-empty">{period === "all" ? "Pick week or month to see who improved most." : "Not enough data yet."}</p>}
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function TeamTab({ me }) {
  const [period, setPeriod] = useState("week"), [league, setLeague] = useState(null), [goals, setGoals] = useState(null), [feed, setFeed] = useState(null), [people, setPeople] = useState([]);
  const [to, setTo] = useState(""), [msg, setMsg] = useState(""), [busy, setBusy] = useState(false), [note, setNote] = useState(null);
  const load = useCallback(() => {
    api.get("/gamification/teams", { params: { period } }).then((r) => setLeague(r.data.teams)).catch(() => setLeague([]));
    api.get("/gamification/team-goals").then((r) => setGoals(r.data)).catch(() => setGoals([]));
    api.get("/gamification/feed").then((r) => setFeed(r.data)).catch(() => setFeed([]));
  }, [period]);
  useEffect(() => { load(); return realtime.on("xp", load); }, [load]);
  useEffect(() => { api.get("/gamification/people").then((r) => setPeople(r.data)).catch(() => {}); }, []);
  const send = async (e) => {
    e.preventDefault();
    if (!to) return setNote({ bad: true, text: "Pick a teammate first." });
    setBusy(true); setNote(null);
    try { await api.post("/gamification/kudos", { toUserId: to, message: msg || undefined }); setNote({ text: "Kudos sent! You both earned XP." }); setMsg(""); setTo(""); load(); }
    catch (x) { setNote({ bad: true, text: err(x, "Could not send kudos.") }); }
    setBusy(false);
  };
  const maxAvg = Math.max(1, ...(league || []).map((t) => t.avg));
  return (
    <div className="ar-cols">
      <div className="ar-stack">
        <section className="ar-card">
          <header><div><h3><Trophy size={17} /> Team league</h3><small className="ar-sub">Ranked by average XP per member, so every team size can win</small></div><Period value={period} onChange={setPeriod} /></header>
          {!league ? <p className="ar-empty">Loading…</p> : !league.length ? <p className="ar-empty">No teams to rank yet.</p> : (
            <div className="ar-league">{league.map((t) => (
              <div key={t.teamId} className={"ar-team" + (t.mine ? " mine" : "")}><span className="rk">{t.rank}</span><span><b>{t.name}{t.mine ? " · your team" : ""}</b><small>{t.active}/{t.members} active · {t.xp} XP total</small><span className="ar-bar brand" style={{ display: "block" }}><i style={{ width: `${(t.avg / maxAvg) * 100}%` }} /></span></span><span className="score"><b>{t.avg}</b><small>avg XP</small></span></div>
            ))}</div>
          )}
        </section>
        <section className="ar-card">
          <header><div><h3>Wins feed</h3><small className="ar-sub">Approved work, closed tickets, badges and kudos</small></div></header>
          {!feed ? <p className="ar-empty">Loading…</p> : !feed.length ? <p className="ar-empty">Wins will show up here as the team delivers.</p> : (
            <ul className="ar-wins">{feed.map((w) => <li key={w.id}><span className="ic">{WIN_ICON[w.action] || "⭐"}</span><Avatar name={w.user.name} /><span className="tx"><b>{w.user.id === me?.user?.id ? "You" : w.user.name}</b> · {w.label}<small>{ago(w.createdAt)}</small></span><em>+{w.points}</em></li>)}</ul>
          )}
        </section>
      </div>
      <div className="ar-stack">
        <section className="ar-card">
          <header><div><h3><Users size={17} /> Weekly team goals</h3><small className="ar-sub">Tasks approved + tickets closed together</small></div></header>
          {!goals ? <p className="ar-empty">Loading…</p> : !goals.length ? <p className="ar-empty">Join a team to share a weekly goal.</p> : goals.map((t) => (
            <div className={"ar-goal" + (t.pct >= 100 ? " hit" : "")} key={t.teamId}>
              <div className="ar-goal-top"><b>{t.name}</b><span>{t.done} / {t.goal}</span></div>
              <div className="ar-bar"><i style={{ width: `${t.pct}%` }} /></div>
              <small>{t.tasks} tasks · {t.tickets} tickets{t.pct >= 100 ? " · Goal reached 🎉" : ""}</small>
            </div>
          ))}
        </section>
        <section className="ar-card">
          <header><div><h3><Heart size={17} /> Give kudos</h3><small className="ar-sub">They get +10 XP, you get +2 (3 a day)</small></div></header>
          <form className="ar-form" onSubmit={send}>
            <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="Teammate"><option value="">— Choose a teammate —</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
            <input value={msg} onChange={(e) => setMsg(e.target.value)} maxLength={140} placeholder="What did they do well? (optional)" />
            <button className="primary" disabled={busy}><Gift size={16} /> {busy ? "Sending…" : "Send kudos"}</button>
            {note && <small className={note.bad ? "bad" : "ok"}>{note.text}</small>}
          </form>
        </section>
      </div>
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
  if (d === null) return <p className="ar-empty">Loading…</p>;
  if (d === false) return <p className="ar-empty">Could not load adoption data.</p>;
  const pct = d.staff ? Math.round((d.active7 / d.staff) * 100) : 0;
  return (
    <div className="ar-stack">
      <div className="ar-kpis">
        <div className="ar-kpi"><b>{pct}%</b><small>weekly adoption</small><div className="ar-bar brand"><i style={{ width: `${pct}%` }} /></div></div>
        <div className="ar-kpi"><b>{d.active7}/{d.staff}</b><small>active this week</small></div>
        <div className="ar-kpi"><b>{d.active30}/{d.staff}</b><small>active this month</small></div>
        <div className="ar-kpi"><b>{d.xp7}</b><small>XP earned in 7 days</small></div>
      </div>
      <div className="ar-cols">
        <section className="ar-card"><header><div><h3><BarChart3 size={17} /> Team activity</h3><small className="ar-sub">Quiet rows are people who have not earned XP this week</small></div></header>
          <div className="ar-scroll"><table className="ar-table"><thead><tr><th>PERSON</th><th>LVL</th><th>XP 7D</th><th>XP 30D</th><th>STREAK</th><th>LAST ACTIVE</th></tr></thead>
            <tbody>{d.people.map((p) => <tr key={p.userId} className={p.xp7 ? "" : "idle"}><td>{p.name}</td><td>{p.level}</td><td>{p.xp7}</td><td>{p.xp30}</td><td>{p.streak}</td><td>{p.lastActive ? ago(p.lastActive) : "—"}</td></tr>)}</tbody></table></div>
        </section>
        <div className="ar-stack">
          <section className="ar-card"><header><div><h3>What drives XP</h3><small className="ar-sub">Last 7 days</small></div></header>
            <ul className="ar-log">{d.byAction.map((a) => <li key={a.action}><span className="pts">{a.count}×</span><span className="lbl">{a.label}</span><small>{a.xp} XP</small></li>)}{!d.byAction.length && <li className="ar-empty">No activity yet.</li>}</ul>
          </section>
          <section className="ar-card"><header><div><h3><Gift size={17} /> Reward someone</h3><small className="ar-sub">Manual bonus XP for exceptional work</small></div></header>
            <form className="ar-form" onSubmit={grant}>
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
  const [tab, setTab] = useState("home");
  const isAdmin = can(me, "admin.view");
  const toggleHidden = async (hideFromBoard) => {
    try { await api.patch("/gamification/settings", { hideFromBoard }); notify?.(hideFromBoard ? "You are hidden from leaderboards" : "You are back on the leaderboards"); realtime.emit("xp", {}); }
    catch { notify?.("Could not save", "error"); }
  };
  const tabs = [["home", "Overview", LayoutGrid], ["quests", "Quests & badges", Target], ["board", "Leaderboard", Trophy], ["team", "Team", Users], ...(isAdmin ? [["adopt", "Adoption", BarChart3]] : [])];
  return (
    <div className="ar">
      {g ? <Hero g={g} me={me} /> : <section className="ar-card"><p className="ar-empty">Loading your progress…</p></section>}
      <div className="ar-nav" role="tablist" aria-label="Arena sections">{tabs.map(([k, l, I]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}><I size={16} /> {l}</button>)}</div>
      {tab === "home" && g && <Overview g={g} setTab={setTab} onToggleHidden={toggleHidden} />}
      {tab === "quests" && g && <QuestsBadges g={g} />}
      {tab === "board" && <Board teams={teams} />}
      {tab === "team" && <TeamTab me={me} />}
      {tab === "adopt" && isAdmin && <Adoption notify={notify} />}
    </div>
  );
}
