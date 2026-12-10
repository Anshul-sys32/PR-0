import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PreferenceStore, explicitPreferenceStatements } from "../../apps/server/src/user-preferences.js";

describe("structured user preferences", () => {
  let db: DatabaseSync;
  let store: PreferenceStore;
  beforeEach(() => { db = new DatabaseSync(":memory:"); store = new PreferenceStore(db); });
  afterEach(() => db.close());

  it("categorizes explicit statements, splits independent choices, and updates the same key", () => {
    store.capture("I prefer dark mode and concise responses.", "first");
    expect(store.profile().categories.ui_ux[0]).toMatchObject({ key: "theme", value: "dark mode", source: "automatic" });
    expect(store.profile().categories.communication[0]).toMatchObject({ key: "response_style", value: "concise responses" });
    store.capture("I prefer light mode.", "second");
    expect(store.profile().categories.ui_ux).toHaveLength(1);
    expect(store.profile().categories.ui_ux[0]?.value).toBe("light mode");
    expect(store.profile().schemaVersion).toBe(1);
  });

  it("does not learn one-off requests, examples, quoted text or credentials", () => {
    for (const text of ["I want to implement Kotlin.", "I prefer dark mode for this task.", "I prefer concise responses. Do not remember this.", "For example, I prefer light mode.", '"I prefer dark mode."', "I prefer password=super-secret.", "I prefer concise responses?"]) {
      expect(explicitPreferenceStatements(text)).toEqual([]);
      store.capture(text);
    }
    expect(store.list()).toEqual([]);
    expect(() => store.set({ category: "other", key: "secret_value" }, "api_key=some-secret")).toThrow();
  });

  it("requires exact user evidence and rejects stale writes and generated subtasks", () => {
    const evidence = "I prefer compact log tables.";
    const proposal = { category: "other" as const, key: "log_tables", value: "compact log tables", evidence };
    expect(store.rememberFromTask("generated-task", evidence, proposal)).toBe(false);
    store.capture(evidence, "old-task");
    expect(store.rememberFromTask("old-task", evidence, { ...proposal, value: "invented" })).toBe(false);
    expect(store.rememberFromTask("old-task", evidence, proposal)).toBe(true);
    expect(store.list()[0]?.value).toBe("compact log tables");
    store.set({ category: "other", key: "log_tables" }, "wide log tables");
    expect(store.rememberFromTask("old-task", evidence, proposal)).toBe(false);
    expect(store.remove({ category: "other", key: "log_tables" })).toBe(true);
    expect(store.rememberFromTask("old-task", evidence, proposal)).toBe(false);
    expect(JSON.stringify(store.profile())).not.toContain("compact log tables");
    expect(JSON.stringify(store.profile())).not.toContain("wide log tables");
  });

  it("learns only exact clarification options from the same conversation", () => {
    store.capture("Design the settings page", "task");
    const question = { question: "Which theme do you generally prefer?", preference: { category: "ui_ux" as const, key: "theme", choices: ["Dark mode", "Light mode"] } };
    expect(store.ask("task", "conversation-a", question).question).toContain("exact option reply");
    store.capture("Dark mode", "other-task", "conversation-b");
    expect(store.list()).toHaveLength(0);
    store.capture("Light mode.", "answer", "conversation-a");
    expect(store.list()[0]?.value).toBe("Light mode");
    store.capture("Dark mode", "later", "conversation-a");
    expect(store.list()[0]?.value).toBe("Light mode");
  });

  it("keeps the profile local by default and invalidates queued captures after opt-out", () => {
    store.capture("I prefer dark mode.", "old");
    expect(store.context("theme", false)).toContain("dark mode");
    expect(store.context("theme", true)).toBeUndefined();
    store.setSettings({ enabled: true, shareWithHostedProviders: true });
    expect(store.context("theme", true)).toContain("dark mode");
    store.setSettings({ enabled: false, shareWithHostedProviders: false });
    store.capture("I prefer light mode.", "disabled");
    expect(store.context("theme", false)).toBeUndefined();
    expect(store.list()[0]?.value).toBe("dark mode");
    store.setSettings({ enabled: true, shareWithHostedProviders: false });
    expect(store.rememberFromTask("old", "I prefer dark mode.", { category: "ui_ux", key: "theme", value: "dark mode", evidence: "I prefer dark mode." })).toBe(false);
    expect(store.context("theme", true)).toBeUndefined();
  });

  it("uses persistent tables without resetting existing preferences", () => {
    store.capture("I prefer concise responses.");
    const reloaded = new PreferenceStore(db);
    expect(reloaded.profile().categories.communication[0]?.value).toBe("concise responses");
  });
});
