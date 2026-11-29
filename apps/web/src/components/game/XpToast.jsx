import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Zap, PartyPopper, Award } from "lucide-react";
import * as realtime from "../../lib/realtime";
import Confetti from "./Confetti";
import GameIcon from "./GameIcon";
import "../../styles/game.css";

// Listens for live "xp" events and shows small "+15 XP" pops; level-ups and badges get a celebration card.
export default function XpToast() {
  const [pops, setPops] = useState([]);
  const [party, setParty] = useState(null);
  const id = useRef(0);

  useEffect(() => realtime.on("xp", (m) => {
    const key = ++id.current;
    if (m.points > 0 && !m.badge) {
      setPops((p) => [...p.slice(-3), { key, points: m.points, label: m.label }]);
      setTimeout(() => setPops((p) => p.filter((x) => x.key !== key)), 3600);
    }
    if (m.levelUp) setParty({ kind: "level", title: `Level ${m.level}`, sub: m.levelTitle, key });
    else if (m.badge) setParty({ kind: "badge", title: m.badge.name, sub: "Badge unlocked", icon: m.badge.icon, key });
  }), []);

  useEffect(() => {
    if (!party) return undefined;
    const t = setTimeout(() => setParty(null), 5200);
    return () => clearTimeout(t);
  }, [party]);

  return (
    <>
      <div className="xp-pops" aria-live="polite">
        {pops.map((p) => <div className="xp-pop" key={p.key}><span className="xp-pop-pts"><Zap size={15} />+{p.points} XP</span><span className="xp-pop-label">{p.label}</span></div>)}
      </div>
      {party && (
        <div className="party-layer" key={party.key} onClick={() => setParty(null)} role="status">
          <Confetti />
          <div className="party-card">
            <div className="party-ico">{party.kind === "level" ? <PartyPopper size={34} /> : party.icon ? <GameIcon name={party.icon} size={34} /> : <Award size={34} />}</div>
            <small>{party.kind === "level" ? "LEVEL UP!" : "NEW BADGE"}</small>
            <b>{party.title}</b>
            <span>{party.sub}</span>
            <Link to="/arena" onClick={() => setParty(null)}>See my progress</Link>
          </div>
        </div>
      )}
    </>
  );
}
