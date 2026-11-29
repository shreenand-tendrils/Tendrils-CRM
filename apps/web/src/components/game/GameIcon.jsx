import { Sparkles, CheckCircle2, Swords, Rocket, Ticket, Crown, Clock, MessageCircle, StickyNote, Heart, Star, Sun, Target, CalendarDays, Flame, Zap, Trophy } from "lucide-react";

const MAP = { spark: Sparkles, check: CheckCircle2, sword: Swords, rocket: Rocket, ticket: Ticket, crown: Crown, clock: Clock, chat: MessageCircle, note: StickyNote, heart: Heart, star: Star, sun: Sun, target: Target, cal: CalendarDays, flame: Flame, zap: Zap, trophy: Trophy };
export default function GameIcon({ name, size = 20 }) {
  const I = MAP[name] || Star;
  return <I size={size} aria-hidden="true" />;
}
