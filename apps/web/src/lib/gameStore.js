import { useEffect, useState } from "react";
import { api } from "../api";
import * as realtime from "./realtime";

// One shared copy of "my game state" for the sidebar chip, Overview widget and Arena page.
let state = null;
let loading = null;
const subs = new Set();
const publish = (next) => { state = next; subs.forEach((fn) => fn(state)); };

export function loadGame(force = false) {
  if (!force && state) return Promise.resolve(state);
  if (!loading) loading = api.get("/gamification/me").then((r) => { publish(r.data); return r.data; }).catch(() => null).finally(() => { loading = null; });
  return loading;
}
/** Called once per app open: pays the daily check-in, extends the streak, returns fresh state. */
export function gameCheckin() {
  return api.post("/gamification/checkin").then((r) => { if (r.data?.enabled !== false) publish(r.data); return r.data; }).catch(() => null);
}
export function resetGame() { state = null; }

export function useGame(enabled = true) {
  const [s, setS] = useState(state);
  useEffect(() => {
    if (!enabled) return undefined;
    subs.add(setS);
    loadGame();
    const off = realtime.on("xp", () => loadGame(true)); // every award refreshes bars, quests and badges
    const off2 = realtime.on("app.refresh", () => loadGame(true));
    return () => { subs.delete(setS); off(); off2(); };
  }, [enabled]);
  return s && s.enabled !== false ? s : null;
}
