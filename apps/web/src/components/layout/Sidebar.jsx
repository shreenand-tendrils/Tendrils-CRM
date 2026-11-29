import { NavLink } from "react-router-dom";
import { LogOut, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import Brand from "../ui/Brand";
import Avatar from "../ui/Avatar";
import DevLogin from "../dev/DevLogin";
import { Flame } from "lucide-react";
import { Link } from "react-router-dom";
import { useGame } from "../../lib/gameStore";
import "../../styles/game.css";
import { primaryNavigation, adminNavigation, utilityNavigation } from "../../lib/navigation";
import { can, ROLE_LABELS, topRole } from "../../lib/rbac";

async function signOut() {
  try {
    localStorage.removeItem("tdl_mode");
    const { csrfToken } = await fetch("/auth/csrf", { credentials: "include" }).then((r) => r.json());
    await fetch("/auth/signout", {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrfToken, callbackUrl: window.location.origin, json: "true" }),
    });
  } finally {
    window.location.reload();
  }
}

// Fixed viewport sidebar; only the navigation region scrolls. Desktop can collapse it to icons; phones use a drawer.
function SideXp({ me, collapsed, onNavigate }) {
  const g = useGame(!!me?.isInternal);
  if (!g) return null;
  return (
    <Link to="/arena" className="side-xp" onClick={onNavigate} title={`Level ${g.level} · ${g.xp} XP · ${g.streak.current}-day streak`}>
      <span className="lvl-badge">{g.level}</span>
      {!collapsed && <span className="side-xp-main"><b><span>{g.title}</span>{g.streak.current > 0 && <span className="flame"><Flame size={13} />{g.streak.current}</span>}</b><span className="xp-bar"><i style={{ width: `${g.pct}%` }} /></span></span>}
    </Link>
  );
}

export default function Sidebar({ me, unread, chatUnread = 0, collapsed, onToggleCollapse, onNavigate }) {
  const badge = (to) => (to === "/notifications" ? unread : to === "/chat" ? chatUnread : 0);
  const item = (n) => {
    const count = badge(n.to);
    return (
      <NavLink key={n.to} to={n.to} end={n.to === "/" || n.to === "/admin"} title={collapsed ? n.label : undefined} onClick={onNavigate}
        className={({ isActive }) => "nav-item" + (isActive ? " active" : "")}>
        <span className="nav-icon"><n.icon size={20} /></span>
        <span className="label">{n.label}</span>
        {count > 0 && <i>{count > 99 ? "99+" : count}</i>}
      </NavLink>
    );
  };

  return (
    <aside className="sidebar" aria-label="Main navigation">
      <div className="brand-row">
        <Brand />
        <button className="side-toggle" onClick={onToggleCollapse} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} title={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
          {collapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
        </button>
        <button className="side-close" onClick={onNavigate} aria-label="Close menu"><X size={20} /></button>
      </div>

      <div className="nav-scroll">
        <label className="nav-label">WORKSPACE</label>
        <nav>{primaryNavigation.filter((n) => !n.staff || me?.isInternal).map(item)}</nav>
        {can(me, "admin.view") && (<><label className="nav-label">ADMIN</label><nav>{adminNavigation.map(item)}</nav></>)}
        <label className="nav-label">ACCOUNT</label>
        <nav>{utilityNavigation.map(item)}</nav>
      </div>

      <div className="side-bottom">
        <DevLogin variant="switcher" />
        {me?.isInternal && <SideXp me={me} collapsed={collapsed} onNavigate={onNavigate} />}
        <div className="user">
          <Avatar name={me?.user?.name || me?.user?.email} />
          <span>
            <b>{me?.user?.name || "Tendrils member"}</b>
            <small>{me?.user?.email}</small>
            <em className="role-pill">{ROLE_LABELS[topRole(me)] || "Member"}</em>
            {me?.modes?.length > 1 && <button type="button" className="user-switch" onClick={() => { localStorage.removeItem("tdl_mode"); window.location.assign("/"); }}>Switch to {me.mode === "CLIENT" ? "Employee" : "Client"}</button>}
          </span>
          <button title="Sign out" aria-label="Sign out" onClick={signOut}><LogOut size={18} /></button>
        </div>
      </div>
    </aside>
  );
}
