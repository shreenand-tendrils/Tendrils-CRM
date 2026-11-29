import { BarChart3, LayoutDashboard, Building2, FolderKanban, Ticket, ListTodo, Users, Activity, Bell, Settings, MessagesSquare, ClipboardCheck, ClipboardList, ShieldCheck, Files, Lock, Flag, Trophy } from "lucide-react";

// staff: hidden from client users (the API also enforces this)
export const primaryNavigation = [
  { label: "Overview", to: "/", icon: LayoutDashboard },
  { label: "Tickets", to: "/tickets", icon: Ticket },
  { label: "Tasks", to: "/tasks", icon: ListTodo, staff: true },
  { label: "Chat", to: "/chat", icon: MessagesSquare, staff: true },
  { label: "Reviews", to: "/reviews", icon: ClipboardCheck, staff: true },
  { label: "Arena", to: "/arena", icon: Trophy, staff: true },
  { label: "Clients", to: "/clients", icon: Building2 },
  { label: "Projects", to: "/projects", icon: FolderKanban },
  { label: "Resources", to: "/resources", icon: Files },
  { label: "Teams", to: "/teams", icon: Users, staff: true },
  // { label: "Daily update", to: "/updates", icon: ClipboardCheck, staff: true },
];
export const adminNavigation = [{ label: "Admin console", to: "/admin", icon: ShieldCheck }, { label: "Reports", to: "/admin/reports", icon: BarChart3 }];
export const utilityNavigation = [{ label: "Activity log", to: "/activity", icon: Activity }, { label: "Notifications", to: "/notifications", icon: Bell }, { label: "Settings", to: "/settings", icon: Settings }];
