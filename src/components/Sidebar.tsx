import { useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import {
  PanelLeftClose, PanelLeftOpen, SquarePen, Search, Briefcase, BarChart3, LineChart, Star, BookOpen, Settings, LogOut,
} from "lucide-react";
import { useAuth, useSettings } from "@/store";
import { signOut } from "@/lib/auth";
import { cn } from "@/lib/format";
import { Logo } from "./ui";
import { InstallAppButton } from "./InstallApp";
import { ChatList } from "./ChatList";

const NAV = [
  { to: "/portfolio", label: "Portfolio", icon: Briefcase },
  { to: "/statistics", label: "Statistics", icon: BarChart3 },
  { to: "/markets", label: "Markets", icon: LineChart },
  { to: "/watchlist", label: "Watchlist", icon: Star },
  { to: "/research", label: "Financial Research", icon: BookOpen },
];

export function Sidebar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const navigate = useNavigate();
  const profile = useSettings((s) => s.profile);
  const avatar = useAuth((s) => s.user?.avatar);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const go = (to: string) => {
    navigate(to);
  };

  const isCollapsed = collapsed;

  return (
      <aside
        className={cn(
          "hidden h-full shrink-0 flex-col border-r border-line bg-bg pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] lg:flex",
          isCollapsed ? "w-[64px]" : "w-[272px]",
        )}
      >
        <div className={cn("flex h-14 items-center px-3", isCollapsed ? "justify-center" : "justify-between")}>
          {!isCollapsed && <button onClick={() => go("/")} className="rounded-lg px-1.5 py-1 hover:bg-elevated"><Logo compact /></button>}
          <button className="btn-ghost p-2 max-lg:hidden" onClick={onToggle} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} title={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
            {collapsed ? <PanelLeftOpen className="h-[18px] w-[18px]" /> : <PanelLeftClose className="h-[18px] w-[18px]" />}
          </button>
        </div>

        <div className="space-y-0.5 px-2">
          <SideButton icon={SquarePen} label="New chat" collapsed={isCollapsed} onClick={() => go("/")} />
          <SideButton
            icon={Search}
            label="Search conversations"
            collapsed={isCollapsed}
            active={searching}
            onClick={() => {
              if (isCollapsed) { onToggle(); setSearching(true); return; }
              // Closing the box must also drop the filter, or the other chats look deleted.
              if (searching) setQuery("");
              setSearching(!searching);
            }}
          />
          {searching && !isCollapsed && (
            <div className="px-1 py-1.5">
              <input autoFocus className="input h-9" aria-label="Search conversations" placeholder="Search chats…" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (setQuery(""), setSearching(false))} />
            </div>
          )}
        </div>

        <nav className="mt-3 space-y-0.5 px-2">
          {!isCollapsed && <div className="label px-2.5 pb-1 pt-2">Workspace</div>}
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              title={isCollapsed ? n.label : undefined}
              className={({ isActive }) =>
                cn("flex items-center gap-3 rounded-xl px-2.5 py-2 text-sm transition-colors", isCollapsed && "justify-center", isActive ? "bg-elevated text-fg" : "text-muted hover:bg-elevated hover:text-fg")
              }
            >
              <n.icon className="h-[18px] w-[18px] shrink-0" />
              {!isCollapsed && <span className="truncate">{n.label}</span>}
            </NavLink>
          ))}
        </nav>

        <div className="mt-3 min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {!isCollapsed && <ChatList query={query} />}
        </div>

        <div className="border-t border-line p-2">
          <InstallAppButton collapsed={isCollapsed} className="px-2.5 py-2" />
          <NavLink
            to="/settings"
            title={isCollapsed ? "Settings" : undefined}
            className={({ isActive }) => cn("flex items-center gap-3 rounded-xl px-2.5 py-2 text-sm transition-colors", isCollapsed && "justify-center", isActive ? "bg-elevated" : "text-muted hover:bg-elevated hover:text-fg")}
          >
            <Settings className="h-[18px] w-[18px] shrink-0" />
            {!isCollapsed && "Settings"}
          </NavLink>
          <NavLink
            to="/profile"
            title={isCollapsed ? profile.name : undefined}
            className={({ isActive }) => cn("mt-0.5 flex items-center gap-3 rounded-xl px-2 py-2 transition-colors hover:bg-elevated", isCollapsed && "justify-center", isActive && "bg-elevated")}
          >
            {avatar ? (
              <img src={avatar} alt="" referrerPolicy="no-referrer" className="h-8 w-8 shrink-0 rounded-full object-cover" />
            ) : (
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-accent/15 text-xs font-semibold text-accent">
                {profile.name.split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase()}
              </span>
            )}
            {!isCollapsed && (
              <span className="min-w-0 text-left">
                <span className="block truncate text-sm font-medium">{profile.name}</span>
                <span className="block truncate text-xs text-muted">{profile.email}</span>
              </span>
            )}
          </NavLink>
          <button
            onClick={async () => { if (!(await signOut())) return; navigate("/login", { replace: true }); }}
            title="Sign out"
            className={cn("mt-0.5 flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-sm text-muted transition-colors hover:bg-elevated hover:text-fg", isCollapsed && "justify-center")}
          >
            <LogOut className="h-[18px] w-[18px] shrink-0" />
            {!isCollapsed && "Sign out"}
          </button>
        </div>
      </aside>
  );
}

function SideButton({ icon: Icon, label, collapsed, onClick, active }: { icon: typeof Search; label: string; collapsed: boolean; onClick: () => void; active?: boolean }) {
  return (
    <button
      onClick={onClick}
      title={collapsed ? label : undefined}
      className={cn("flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-sm transition-colors hover:bg-elevated", collapsed && "justify-center", active ? "bg-elevated text-fg" : "text-fg/90")}
    >
      <Icon className="h-[18px] w-[18px] shrink-0" />
      {!collapsed && label}
    </button>
  );
}
