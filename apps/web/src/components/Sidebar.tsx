import { useEffect, useState, type ReactNode } from "react";

export type WorkspaceView = "agent" | "plans" | "files" | "terminal" | "source-control" | "todos" | "memory" | "usage" | "approvals" | "preferences";

type ProjectOption = { id: string; name: string };
type ConversationOption = { id: string };

type SidebarProps = {
  projects: ProjectOption[];
  activeProjectId?: string;
  conversations: ConversationOption[];
  activeConversationId?: string;
  pendingApprovalCount: number;
  view: WorkspaceView;
  collapsed: boolean;
  mobileOpen: boolean;
  onProjectChange: (projectId: string) => void;
  onConversationChange: (conversationId: string) => void;
  onNewProject: () => void;
  onNewTask: () => void;
  onNavigate: (view: WorkspaceView) => void;
  onToggleCollapsed: () => void;
  onCloseMobile: () => void;
};

type NavItem = { id: WorkspaceView; label: string; mark: string };
type NavGroupProps = {
  title: string;
  items: NavItem[];
  active: WorkspaceView;
  collapsed: boolean;
  badgeCount?: number;
  onNavigate: (view: WorkspaceView) => void;
};

function NavIcon({ view }: { view: WorkspaceView }) {
  const paths: Record<WorkspaceView, string> = {
    agent: "M4 5h16v11H9l-5 4z M8 9h8 M8 12h5",
    plans: "M5 4h14v16H5z M8 8l1 1 2-2 M13 8h3 M8 13l1 1 2-2 M13 13h3",
    files: "M3 7V5h7l2 2h9v13H3z M3 10h18",
    terminal: "M3 5h18v14H3z M7 9l3 3-3 3 M13 15h4",
    "source-control": "M6 6v12 M6 12h8a4 4 0 0 0 4-4 M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6 M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6 M18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
    todos: "M4 5h4v4H4z M11 7h9 M4 15h4v4H4z M11 17h9",
    memory: "M5 3h14v18H5z M8 7h8 M8 11h8 M8 15h5",
    usage: "M4 20V10h4v10 M10 20V4h4v16 M16 20v-7h4v7",
    approvals: "M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6z M8 12l3 3 5-5",
    preferences: "M4 6h16 M4 12h16 M4 18h16 M8 4v4 M16 10v4 M10 16v4"
  };
  return <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={paths[view]} /></svg>;
}

function NavGroup({ title, items, active, collapsed, badgeCount = 0, onNavigate }: NavGroupProps) {
  return (
    <section className="nav-group" aria-label={title}>
      {!collapsed && <h2>{title}</h2>}
      <nav aria-label={title}>
        {items.map((item) => (
          <button
            aria-current={active === item.id ? "page" : undefined}
            aria-label={item.label}
            className={active === item.id ? "nav-link selected" : "nav-link"}
            key={item.id}
            onClick={() => onNavigate(item.id)}
            title={collapsed ? item.label : undefined}
            type="button"
          >
            <span className="nav-mark" aria-hidden="true"><NavIcon view={item.id} /></span>
            {!collapsed && <span className="nav-label">{item.label}</span>}
            {item.id === "approvals" && badgeCount > 0 && <span className="nav-count" aria-label={`${badgeCount} pending`}>{badgeCount}</span>}
          </button>
        ))}
      </nav>
    </section>
  );
}

export function Sidebar({
  projects, activeProjectId, conversations, activeConversationId, pendingApprovalCount, view, collapsed, mobileOpen,
  onProjectChange, onConversationChange, onNewProject, onNewTask, onNavigate, onToggleCollapsed, onCloseMobile
}: SidebarProps) {
  const [phone, setPhone] = useState(() => window.matchMedia("(max-width: 800px)").matches);
  const [mobileGroup, setMobileGroup] = useState<string | null>(null);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 800px)");
    const update = () => setPhone(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => { if (!mobileOpen) setMobileGroup(null); }, [mobileOpen]);
  useEffect(() => {
    if (!phone || !mobileOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      if (mobileGroup) setMobileGroup(null);
      else onCloseMobile();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phone, mobileOpen, mobileGroup, onCloseMobile]);
  const compact = collapsed && !phone;
  const groups: Array<{ title: string; items: NavItem[] }> = [
    { title: "Build", items: [
      { id: "agent", label: "Agent", mark: "AG" },
      { id: "plans", label: "Plans & tasks", mark: "PL" },
      { id: "files", label: "Files", mark: "FI" },
      { id: "terminal", label: "Terminal", mark: "TE" },
      { id: "source-control", label: "Source control", mark: "SC" }
    ] },
    { title: "Project", items: [
      { id: "todos", label: "TODOs", mark: "TD" },
      { id: "memory", label: "Memory", mark: "ME" },
      { id: "usage", label: "Usage", mark: "US" }
    ] },
    { title: "Review", items: [{ id: "approvals", label: "Approvals", mark: "AP" }] },
    { title: "Personal", items: [{ id: "preferences", label: "Preferences", mark: "PR" }] }
  ];
  const nav = (nextView: WorkspaceView) => {
    onNavigate(nextView);
    onCloseMobile();
  };
  const contents: ReactNode = (
    <>
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">PR</span>
        {!compact && <div><strong>PR-0</strong><small>Local coding workspace</small></div>}
        <button className="mobile-nav-back icon-button" aria-label={mobileGroup ? "Back to navigation categories" : "Back to workspace"} onClick={() => mobileGroup ? setMobileGroup(null) : onCloseMobile()} type="button">←</button>
        <button className="sidebar-collapse desktop-collapse" aria-label={compact ? "Expand navigation" : "Collapse navigation"} title={compact ? "Expand navigation" : "Collapse navigation"} onClick={onToggleCollapsed} type="button">{compact ? ">" : "<"}</button>
      </div>
      <div className="workspace-switcher" hidden={phone && mobileGroup !== null}>
        {!compact && <label htmlFor="workspace-select">Workspace</label>}
        <select id="workspace-select" aria-label="Active workspace" value={activeProjectId ?? ""} onChange={(event) => onProjectChange(event.target.value)}>
          <option value="">Select workspace</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        {!compact && <button className="quiet-button new-project" onClick={onNewProject} type="button">+ Add workspace</button>}
      </div>
      <button className="new-task-button" aria-label="New task" hidden={phone && mobileGroup !== null} onClick={() => { onNewTask(); nav("agent"); }} type="button">
        <span aria-hidden="true">+</span>{!compact && "New task"}
      </button>
      <div className="sidebar-navigation">
        {phone ? <>
          <h2 className="mobile-page-title">{mobileGroup ?? "Workspace navigation"}</h2>
          {mobileGroup ? groups.filter(group => group.title === mobileGroup).map(group => <NavGroup key={group.title} {...group} active={view} collapsed={false} badgeCount={pendingApprovalCount} onNavigate={nav} />) :
            groups.map(group => <button key={group.title} className="navigation-card" onClick={() => setMobileGroup(group.title)} type="button"><span className="navigation-card-copy"><b>{group.title}</b><small>{group.items.map(item => item.label).join(" · ")}</small></span>{group.title === "Review" && pendingApprovalCount > 0 && <span className="nav-count">{pendingApprovalCount}</span>}<span aria-hidden="true">›</span></button>)}
        </> : groups.map((group) => <NavGroup key={group.title} {...group} active={view} collapsed={compact} badgeCount={pendingApprovalCount} onNavigate={nav} />)}
      </div>
      {!compact && (!phone || !mobileGroup) && <details className="recent-conversations">
        <summary>Recent conversations</summary>
        <div className="conversation-links">
          {conversations.map((conversation, index) => (
            <button
              aria-current={activeConversationId === conversation.id ? "page" : undefined}
              className={activeConversationId === conversation.id ? "conversation-link selected" : "conversation-link"}
              key={conversation.id}
              onClick={() => { onConversationChange(conversation.id); nav("agent"); }}
              type="button"
            >Conversation {conversations.length - index}</button>
          ))}
          {!conversations.length && <small>No conversations yet</small>}
        </div>
      </details>}
      <a hidden={phone && mobileGroup !== null} className="nav-link" href="https://github.com/Anshul-sys32" target="_blank" rel="noopener noreferrer" aria-label="Developer GitHub profile · Anshul-sys32" title="Developed by Anshul Chauhan · GitHub">
        <span className="nav-mark" aria-hidden="true">GH</span>
        {!compact && <span className="nav-label">Developer · GitHub</span>}
      </a>
      <a hidden={phone && mobileGroup !== null} className="nav-link" href="https://support.anshulchauhan405405.workers.dev/" target="_blank" rel="noopener noreferrer" aria-label="Buy me a coffee · Support the developer" title="Support the developer">
        <span className="nav-mark" aria-hidden="true">☕</span>
        {!compact && <span className="nav-label">Buy me a coffee</span>}
      </a>
      <div className="sidebar-safety"><span className="status-dot" aria-hidden="true" />{!compact && <span>Local API · loopback</span>}</div>
    </>
  );

  return (
    <>
      <aside className={`app-sidebar${compact ? " is-collapsed" : ""}${mobileOpen ? " is-mobile-open" : ""}`} aria-label="Workspace navigation" inert={phone && !mobileOpen}>
        {contents}
      </aside>
    </>
  );
}
