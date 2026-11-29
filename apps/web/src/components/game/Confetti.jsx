import { useMemo } from "react";

const COLORS = ["#5b4bf0", "#ffb020", "#1fb67a", "#ff5d7a", "#2ea8ff", "#a855f7"];
// Pure CSS confetti burst (no library). Respects reduced-motion via game.css.
export default function Confetti({ count = 46 }) {
  const bits = useMemo(() => Array.from({ length: count }, (_, i) => ({
    left: Math.random() * 100, delay: Math.random() * 0.35, dur: 1.6 + Math.random() * 1.4, rot: Math.random() * 720 - 360,
    drift: Math.random() * 160 - 80, color: COLORS[i % COLORS.length], w: 6 + Math.random() * 6,
  })), [count]);
  return (
    <div className="confetti" aria-hidden="true">
      {bits.map((b, i) => <i key={i} style={{ left: `${b.left}%`, width: b.w, height: b.w * 1.6, background: b.color, animationDelay: `${b.delay}s`, animationDuration: `${b.dur}s`, "--drift": `${b.drift}px`, "--rot": `${b.rot}deg` }} />)}
    </div>
  );
}
