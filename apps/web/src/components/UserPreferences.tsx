import { useCallback, useEffect, useRef, useState } from "react";

const categories = [
  { id: "communication", label: "Communication", description: "Response length, tone and prompt style" },
  { id: "ui_ux", label: "UI & UX", description: "Theme, navigation, layout and visual preferences" },
  { id: "coding", label: "Coding", description: "Languages, conventions and code style" },
  { id: "workflow", label: "Workflow", description: "Git habits, implementation process and delivery" },
  { id: "tools", label: "Tools & models", description: "Preferred tools, environments and AI providers" },
  { id: "documentation", label: "Documentation", description: "Formatting and documentation style" },
  { id: "testing", label: "Testing", description: "Testing and verification preferences" },
  { id: "other", label: "Other", description: "Additional durable preferences" }
] as const;
type Category = typeof categories[number]["id"];
type Entry = { category: Category; key: string; value: string; source: "user" | "automatic" | "agent"; createdAt: string; updatedAt: string };
type Profile = { schemaVersion: number; settings: { enabled: boolean; shareWithHostedProviders: boolean }; categories: Record<Category, Entry[]> };
type Api = <T>(path: string, init?: RequestInit) => Promise<T>;
type Draft = { key: string; value: string; editing: boolean };

export function UserPreferences({ api }: { api: Api }) {
  const [profile, setProfile] = useState<Profile>();
  const [category, setCategory] = useState<Category>();
  const [draft, setDraft] = useState<Draft>();
  const [confirmKey, setConfirmKey] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestVersion = useRef(0);
  const mounted = useRef(false);
  const refresh = useCallback(async (showError = true) => {
    const version = ++requestVersion.current;
    try {
      const next = await api<Profile>("/preferences");
      if (mounted.current && version === requestVersion.current) { setProfile(next); if (showError) setError(""); }
    } catch (cause) {
      if (mounted.current && version === requestVersion.current && showError) setError(cause instanceof Error ? cause.message : "Could not load preferences");
    }
  }, [api]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; requestVersion.current++; };
  }, [refresh]);
  useEffect(() => {
    if (busy || draft || confirmKey) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(false); }, 5000);
    return () => window.clearInterval(timer);
  }, [busy, draft, confirmKey, refresh]);
  const mutate = async (path: string, init: RequestInit) => {
    if (busy) return false;
    requestVersion.current++;
    setBusy(true); setError("");
    try { const next = await api<Profile>(path, init); if (mounted.current) setProfile(next); return true; }
    catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : "Could not update preferences"); return false; }
    finally { if (mounted.current) setBusy(false); }
  };
  const save = async () => {
    if (!category || !draft || !/^[a-z][a-z0-9_]{0,63}$/.test(draft.key.trim()) || !draft.value.trim()) return;
    if (!draft.editing && profile?.categories[category].some(entry => entry.key === draft.key.trim())) { setError("That key already exists. Use Edit to update it."); return; }
    if (await mutate("/preferences/" + category + "/" + encodeURIComponent(draft.key.trim()), { method: "PUT", body: JSON.stringify({ value: draft.value }) })) setDraft(undefined);
  };
  const exportProfile = async () => {
    setError(""); setBusy(true); requestVersion.current++;
    try {
      const exported = await api<Profile>("/preferences/export");
      const url = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2) + "\n"], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = "pr0-user-preferences.json";
      document.body.append(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not export preferences"); }
    finally { setBusy(false); }
  };
  const total = profile ? Object.values(profile.categories).reduce((sum, entries) => sum + entries.length, 0) : 0;
  const selected = categories.find(item => item.id === category);
  return <section className="tool-view user-preferences">
    <div className="view-intro"><p className="eyebrow">PERSONALIZATION</p><h2>User preferences</h2><p>Durable preferences follow you across local workspaces. They are separate from project memory and never override current instructions or approval rules.</p></div>
    {error && <p role="alert" className="inline-error">{error}</p>}
    {!profile ? <div className="empty-state" role="status">{error ? "Preferences are unavailable." : "Loading preferences…"} <button className="secondary-button" onClick={() => void refresh()} type="button">Refresh</button></div> : <>
      <section className="tool-section preferences-controls" aria-label="Preference controls">
        <div className="section-toolbar"><b>{total} saved preferences</b><button className="secondary-button" disabled={busy} onClick={() => void refresh()} type="button">Refresh</button><button className="secondary-button" disabled={busy} onClick={() => void exportProfile()} type="button">Export JSON</button></div>
        <label className="preference-switch"><input type="checkbox" checked={profile.settings.enabled} disabled={busy} onChange={event => void mutate("/preferences/settings", { method: "PUT", body: JSON.stringify({ ...profile.settings, enabled: event.target.checked }) })} /><span>Automatic learning and personalization<small>Save explicit durable preferences and use relevant entries in future tasks. Turning this off keeps your existing entries but stops automatic capture and use.</small></span></label>
        <label className="preference-switch"><input type="checkbox" checked={profile.settings.shareWithHostedProviders} disabled={busy || !profile.settings.enabled} onChange={event => void mutate("/preferences/settings", { method: "PUT", body: JSON.stringify({ ...profile.settings, shareWithHostedProviders: event.target.checked }) })} /><span>Share saved preferences with hosted providers<small>Off by default. If enabled, relevant entries may be sent only on routes you separately authorize for that run. Your current messages remain subject to the normal provider consent.</small></span></label>
      </section>
      {!selected ? <div className="preference-categories">{categories.map(item => <button key={item.id} className="navigation-card" type="button" onClick={() => { setCategory(item.id); setDraft(undefined); setConfirmKey(undefined); setError(""); }}><span className="navigation-card-copy"><b>{item.label}</b><small>{item.description} · {profile.categories[item.id].length} saved</small></span><span aria-hidden="true">›</span></button>)}</div> :
      <section className="tool-section">
        <div className="preference-detail-title"><button type="button" className="icon-button" aria-label="Back to preference categories" onClick={() => { setCategory(undefined); setDraft(undefined); setConfirmKey(undefined); setError(""); }}>←</button><h3>{selected.label}</h3><button className="secondary-button" disabled={busy || Boolean(draft)} type="button" onClick={() => { setDraft({ key: "", value: "", editing: false }); setConfirmKey(undefined); }}>Add preference</button></div>
        {draft && <form className="preference-editor" onSubmit={event => { event.preventDefault(); void save(); }}><label>Preference key<input className="preference-key" value={draft.key} readOnly={draft.editing} maxLength={64} pattern="[a-z][a-z0-9_]{0,63}" required placeholder="e.g. navigation" onChange={event => setDraft({ ...draft, key: event.target.value.toLowerCase().replaceAll(" ", "_") })} /></label><label>Preference value<textarea value={draft.value} maxLength={300} required onChange={event => setDraft({ ...draft, value: event.target.value })} placeholder="A durable preference, not a password or secret" /></label><div className="form-actions"><button className="primary-button" disabled={busy || !draft.key.trim() || !draft.value.trim()} type="submit">Save preference</button><button className="secondary-button" disabled={busy} type="button" onClick={() => setDraft(undefined)}>Cancel</button></div></form>}
        {profile.categories[selected.id].length ? profile.categories[selected.id].map(entry => <article className="preference-entry" key={entry.key}>
          <div className="preference-entry-copy"><b>{entry.key.replaceAll("_", " ")}</b><p>{entry.value}</p><small>{entry.source === "user" ? "Manually saved" : "Automatically learned"} · Updated {new Date(entry.updatedAt).toLocaleString()}</small></div>
          <div className="preference-entry-actions">{confirmKey === entry.key ? <><button className="secondary-button" disabled={busy} type="button" onClick={async () => { if (await mutate("/preferences/" + selected.id + "/" + encodeURIComponent(entry.key), { method: "DELETE" })) { setConfirmKey(undefined); if (draft?.key === entry.key) setDraft(undefined); } }}>Confirm delete</button><button className="secondary-button" disabled={busy} type="button" onClick={() => setConfirmKey(undefined)}>Cancel</button></> : <><button className="secondary-button" disabled={busy} type="button" onClick={() => { setDraft({ key: entry.key, value: entry.value, editing: true }); setConfirmKey(undefined); }}>Edit</button><button className="secondary-button" disabled={busy} type="button" onClick={() => setConfirmKey(entry.key)}>Delete</button></>}</div>
        </article>) : <div className="empty-state">No saved preferences in this category yet. You can add one or state a lasting preference while talking to PR-0.</div>}
      </section>}
      <p className="empty-state">Example: “I prefer concise responses.” A later correction such as “I prefer detailed responses” updates the same preference. Export includes the current categorized profile, not conversation history. Removing an entry does not erase its original conversation or task text.</p>
    </>}
  </section>;
}
