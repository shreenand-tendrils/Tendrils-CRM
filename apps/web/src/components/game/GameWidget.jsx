import { Link } from "react-router-dom";
import { Flame, Trophy, ChevronRight } from "lucide-react";
import { useGame } from "../../lib/gameStore";
import GameIcon from "./GameIcon";
import "../../styles/game.css";

export const XpBar = ({ pct }) => <div className="xp-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${pct}%` }} /></div>;

// Overview card: level, XP bar, streak and today's quests. The nudge that brings people back every day.
export default function GameWidget() {
  const g = useGame();
  if (!g) return null;
  const daily = g.quests.filter((q) => q.period === "day");
  const open = daily.filter((q) => !q.done).length;
  return (
    <section className="panel game-widget">
      <div className="gw-top">
        <div className="gw-level"><span className="lvl-badge">{g.level}</span><div><b>{g.title}</b><small>{g.into} / {g.span} XP to level {g.level + 1}</small></div></div>
        <div className={"gw-streak" + (g.streak.current ? " on" : "")} title={g.streak.activeToday ? "You’re active today" : "Do anything today to keep your streak"}><Flame size={20} /><b>{g.streak.current}</b><small>day streak</small></div>
        <Link className="ghost gw-link" to="/arena"><Trophy size={15} /> Arena <ChevronRight size={14} /></Link>
      </div>
      <XpBar pct={g.pct} />
      <div className="gw-quests">
        <small className="gw-title">TODAY’S QUESTS · {open ? `${open} to go` : "all done 🎉"}</small>
        {daily.map((q) => (
          <div key={q.id} className={"gw-quest" + (q.done ? " done" : "")}>
            <span className="gw-q-ico"><GameIcon name={q.icon} size={16} /></span>
            <span className="gw-q-text"><b>{q.title}</b><small>{q.desc}</small></span>
            <span className="gw-q-prog">{q.value}/{q.goal}</span>
            <span className="gw-q-xp">+{q.xp}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
