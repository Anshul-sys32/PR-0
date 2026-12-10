import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../../apps/server/src/app.js";
import { DatabaseService } from "../../apps/server/src/db.js";
import type { FastifyInstance } from "fastify";
import type { ModelAdapter, ModelRequest, ModelRequestOptions, ModelResponse } from "@pr-0/model-gateway";
import { OllamaAdapter, OpenRouterAdapter } from "@pr-0/model-gateway";

class AbortableTestAdapter implements ModelAdapter {
  readonly providerId = "ollama";
  readonly requests: ModelRequest[] = [];
  private markStarted!: () => void;
  readonly started = new Promise<void>((resolve) => { this.markStarted = resolve; });
  getCapabilities() { return { streaming: false, toolCalling: true, structuredOutput: false, vision: false, supportsCancellation: true }; }
  async generate(request: ModelRequest, options?: ModelRequestOptions): Promise<ModelResponse> {
    this.requests.push(request);
    this.markStarted();
    return new Promise<ModelResponse>((_resolve, reject) => {
      if (options?.signal?.aborted) { reject(options.signal.reason); return; }
      options?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
  }
}

class RecordingModelAdapter implements ModelAdapter {
  readonly providerId = "ollama";
  readonly requests: ModelRequest[] = [];
  getCapabilities() { return { streaming: false, toolCalling: true, structuredOutput: false, vision: false, supportsCancellation: true }; }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: `Response to ${request.messages.at(-1)?.content ?? ""}`, toolCalls: [], finishReason: "stop", usage: {} };
  }
}

class RetryingTestAdapter implements ModelAdapter {
  readonly providerId = "ollama";
  attempts = 0;
  getCapabilities() { return { streaming: false, toolCalling: true, structuredOutput: false, vision: false, supportsCancellation: true }; }
  async generate(): Promise<ModelResponse> {
    this.attempts++;
    if (this.attempts < 3) throw new Error("Provider HTTP 503: temporarily unavailable");
    return { content: "Recovered after transient failures", toolCalls: [], finishReason: "stop", usage: {} };
  }
}

class WriteProposalAdapter implements ModelAdapter {
  readonly providerId = "ollama";
  readonly requests: ModelRequest[] = [];
  private readonly proposals: Array<{ path: string; content: string; overwrite?: boolean }>;
  private currentProposal: { path: string; content: string; overwrite?: boolean } | undefined;
  constructor(proposals: Array<{ path: string; content: string; overwrite?: boolean }>) { this.proposals = [...proposals]; }
  getCapabilities() { return { streaming: false, toolCalling: true, structuredOutput: false, vision: false, supportsCancellation: true }; }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const last = request.messages.at(-1);
    if (last?.role === "user") {
      this.currentProposal = this.proposals.shift();
      if (!this.currentProposal) throw new Error("No write proposal configured");
      return { content: "I propose this file change.", toolCalls: [{ id: `write-${this.requests.length}`, name: "filesystem.write", input: this.currentProposal }], finishReason: "tool_calls", usage: {} };
    }
    return { content: `Verified tool response: ${last?.content ?? "empty"}`, toolCalls: [], finishReason: "stop", usage: {} };
  }
}

class PlanResponseAdapter implements ModelAdapter {
  readonly providerId = "ollama";
  constructor(private readonly content: string) {}
  getCapabilities() { return { streaming: false, toolCalling: true, structuredOutput: false, vision: false, supportsCancellation: true }; }
  async generate(): Promise<ModelResponse> { return { content: this.content, toolCalls: [], finishReason: "stop", usage: { inputTokens: 25, outputTokens: 40 } }; }
}

class ConcurrentPlanAdapter implements ModelAdapter {
  readonly providerId = "ollama";
  activeTaskCalls = 0;
  maxConcurrentTaskCalls = 0;
  constructor(private readonly pause: (milliseconds: number) => Promise<void>) {}
  getCapabilities() { return { streaming: false, toolCalling: true, structuredOutput: false, vision: false, supportsCancellation: true }; }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.system.includes("You are a task planner.")) return {
      content: JSON.stringify({ summary: "Two independent tasks followed by two dependent tasks.", tasks: [
        { title: "Inspect UI", description: "Inspect UI requirements", role: "architect", dependsOn: [], acceptanceCriteria: ["List UI constraints"] },
        { title: "Inspect API", description: "Inspect API requirements", role: "architect", dependsOn: [], acceptanceCriteria: ["List API constraints"] },
        { title: "Implement feature", description: "Implement the feature", role: "backend", dependsOn: [0, 1], acceptanceCriteria: ["Implement behavior"] },
        { title: "Verify feature", description: "Verify the feature", role: "qa", dependsOn: [2], acceptanceCriteria: ["Run checks"] }
      ] }), toolCalls: [], finishReason: "stop", usage: { inputTokens: 10, outputTokens: 50 }
    };
    this.activeTaskCalls++;
    this.maxConcurrentTaskCalls = Math.max(this.maxConcurrentTaskCalls, this.activeTaskCalls);
    await this.pause(20);
    this.activeTaskCalls--;
    return { content: `Finished ${request.messages.at(-1)?.content ?? "task"}`, toolCalls: [], finishReason: "stop", usage: { inputTokens: 5, outputTokens: 5 } };
  }
}

let app: FastifyInstance; let directory: string;
beforeAll(async () => { directory = mkdtempSync(join(tmpdir(), "pr0-test-")); app = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "test.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 3, MAX_TOOL_STEPS_PER_TASK: 40 }, undefined, [new AbortableTestAdapter()]); });
afterAll(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
describe("local workflow", () => {
  it("captures explicit preferences across workspaces and includes them in a local model request", async () => {
    const adapter = new RecordingModelAdapter();
    const preferenceApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "preferences.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 3, MAX_TOOL_STEPS_PER_TASK: 40 }, undefined, [adapter]);
    try {
      const first = (await preferenceApp.inject({ method: "POST", url: "/api/projects", payload: { name: "pref-first", rootPath: directory } })).json().project;
      const second = (await preferenceApp.inject({ method: "POST", url: "/api/projects", payload: { name: "pref-second", rootPath: directory } })).json().project;
      const conversation = (await preferenceApp.inject({ method: "POST", url: "/api/conversations", payload: { projectId: first.id } })).json().conversation;
      await preferenceApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "I prefer dark mode." } });
      await preferenceApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "I prefer light mode." } });
      const profile = (await preferenceApp.inject("/api/preferences")).json();
      expect(profile.categories.ui_ux).toHaveLength(1);
      expect(profile.categories.ui_ux[0]).toMatchObject({ key: "theme", value: "light mode" });
      const task = (await preferenceApp.inject({ method: "POST", url: `/api/projects/${second.id}/tasks`, payload: { title: "Design dashboard", description: "Design a dashboard theme" } })).json().task;
      const result = await preferenceApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(result.statusCode).toBe(200);
      expect(adapter.requests[0]?.messages[0]?.content).toContain('"key":"theme","value":"light mode"');
      expect(adapter.requests[0]?.system).toContain("SKILL: USER PREFERENCES");
      const edited = await preferenceApp.inject({ method: "PUT", url: "/api/preferences/ui_ux/theme", payload: { value: "dark mode" } });
      expect(edited.json().categories.ui_ux[0].source).toBe("user");
      const exported = await preferenceApp.inject("/api/preferences/export");
      expect(exported.headers["content-disposition"]).toContain("pr0-user-preferences.json");
      expect(exported.json().schemaVersion).toBe(1);
      expect(exported.json().categories.ui_ux[0].value).toBe("dark mode");
      const invalid = await preferenceApp.inject({ method: "PUT", url: "/api/preferences/other/secret_value", payload: { value: "password=example-secret" } });
      expect(invalid.statusCode).toBe(400);
      const deleted = await preferenceApp.inject({ method: "DELETE", url: "/api/preferences/ui_ux/theme" });
      expect(deleted.json().categories.ui_ux).toEqual([]);
    } finally { await preferenceApp.close(); }
  });
  it("reports live local-provider availability and discovered models without API credentials", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ models: [{ name: "qwen2.5-coder:7b" }] }), { status: 200 }));
    const providerApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "provider-status.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 2, MAX_TOOL_STEPS_PER_TASK: 40 }, undefined, [new OllamaAdapter("http://127.0.0.1:11434", fetcher)]);
    try {
      const response = await providerApp.inject("/api/providers");
      const local = response.json().providers.find((provider: { id: string }) => provider.id === "ollama");
      expect(local).toMatchObject({ configured: true, integrationType: "local", status: "connected", models: ["qwen2.5-coder:7b"] });
      expect(response.json().providers.find((provider: { id: string }) => provider.id === "mock")).toMatchObject({ integrationType: "test", status: "test" });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { await providerApp.close(); }
  });

  it("routes an explicitly consented OpenRouter free model through the normal agent loop and blocks unsafe policies before network access", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (init?.method === "GET") return new Response(JSON.stringify({ data: [
        { id: "org/free-coder:free", name: "Free Coder", context_length: 64000, pricing: { prompt: "0", completion: "0", request: "0" }, supported_parameters: ["tools"] },
        { id: "org/paid-coder", name: "Paid Coder", context_length: 128000, pricing: { prompt: "0.000001", completion: "0.000002", request: "0" }, supported_parameters: ["tools"] }
      ] }), { status: 200 });
      const body = JSON.parse(String(init?.body)) as { model: string; messages: Array<{ role: string; content: string }> };
      return new Response(JSON.stringify({ model: body.model, choices: [{ finish_reason: "stop", message: { content: `OpenRouter answered: ${body.messages.at(-1)?.content ?? ""}` } }], usage: { prompt_tokens: 18, completion_tokens: 9, cost: 0 } }), { status: 200 });
    });
    const providerApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "openrouter.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 2, MAX_TOOL_STEPS_PER_TASK: 40, OPENROUTER_API_KEY: "test-openrouter-key" }, undefined, [new OpenRouterAdapter("test-openrouter-key", undefined, fetcher)]);
    try {
      const project = (await providerApp.inject({ method: "POST", url: "/api/projects", payload: { name: "openrouter-test", rootPath: directory } })).json().project;
      const task = (await providerApp.inject({ method: "POST", url: "/api/projects/:projectId/tasks".replace(":projectId", project.id), payload: { title: "OpenRouter test", description: "Summarize the request", role: "orchestrator", dependencies: [], acceptanceCriteria: [], priority: 0 } })).json().task;
      const localOnly = await providerApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "openrouter", modelId: "org/free-coder:free", localOnly: true, freeOnly: true, hostedConsent: true } });
      expect(localOnly.statusCode).toBe(400);
      expect(localOnly.json().error).toContain("Local-only mode");
      expect(fetcher).not.toHaveBeenCalled();
      const noConsent = await providerApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "openrouter", modelId: "org/free-coder:free", freeOnly: true, hostedConsent: false } });
      expect(noConsent.statusCode).toBe(400);
      expect(noConsent.json().error).toContain("consent");
      expect(fetcher).not.toHaveBeenCalled();
      const noConsentPlan = await providerApp.inject({ method: "POST", url: `/api/projects/${project.id}/plan`, payload: { description: "Create a plan", providerId: "openrouter", modelId: "org/free-coder:free", freeOnly: true, hostedConsent: false } });
      expect(noConsentPlan.statusCode).toBe(400);
      expect(noConsentPlan.json().error).toContain("consent");
      expect(fetcher).not.toHaveBeenCalled();
      const paidModel = await providerApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "openrouter", modelId: "org/paid-coder", freeOnly: true, hostedConsent: true } });
      expect(paidModel.statusCode).toBe(400);
      expect(paidModel.json().error).toContain("free model");
      expect(fetcher).toHaveBeenCalledTimes(1);
      const response = await providerApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "openrouter", modelId: "org/free-coder:free", freeOnly: true, hostedConsent: true } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ provider: "openrouter", model: "org/free-coder:free", result: { status: "completed", summary: "OpenRouter answered: Summarize the request" } });
      expect(fetcher).toHaveBeenCalledTimes(2);
      const secretTask = (await providerApp.inject({ method: "POST", url: `/api/projects/${project.id}/tasks`, payload: { title: "Secret test", description: "Use OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456", role: "orchestrator", dependencies: [], acceptanceCriteria: [], priority: 0 } })).json().task;
      const blockedSecret = await providerApp.inject({ method: "POST", url: `/api/tasks/${secretTask.id}/run`, payload: { providerId: "openrouter", modelId: "org/free-coder:free", freeOnly: true, hostedConsent: true } });
      expect(blockedSecret.statusCode).toBe(400);
      expect(blockedSecret.json().error).toContain("Credential-like content");
      expect(fetcher).toHaveBeenCalledTimes(2);
      const providers = await providerApp.inject("/api/providers");
      expect(providers.json().providers.find((provider: { id: string }) => provider.id === "openrouter")).toMatchObject({ configured: true, integrationType: "api", status: "configured", modelCatalog: true });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { await providerApp.close(); }
  });

  it("rejects non-HTTPS and local destinations for public web research", async () => {
    for (const url of ["http://example.org/page", "https://127.0.0.1/", "https://localhost/"]) {
      const response = await app.inject({ method: "POST", url: "/api/web/research", payload: { url } });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBeTruthy();
    }
  });

  it("rejects local browser automation targets before launching Chromium", async () => {
    const response = await app.inject({ method: "POST", url: "/api/browser/automate", payload: { url: "https://127.0.0.1/", actions: [] } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("public DNS hostname");
    const unsafeSelector = await app.inject({ method: "POST", url: "/api/browser/automate", payload: { url: "https://example.org/", actions: [{ type: "click", selector: "a[href^='javascript']" }] } });
    expect(unsafeSelector.statusCode).toBe(400);
  });

  it("persists and runs a mock task", async () => {
    expect((await app.inject("/health")).json().ok).toBe(true);
    const project = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "test", rootPath: directory } })).json().project;
    expect((await app.inject({ method: "POST", url: "/api/projects", payload: { name: "escape", rootPath: `${directory}-other` } })).statusCode).toBe(403);
    symlinkSync("/tmp", join(directory, "workspace-link"));
    expect((await app.inject({ method: "POST", url: "/api/projects", payload: { name: "symlink escape", rootPath: join(directory, "workspace-link") } })).statusCode).toBe(403);
    const conversation = (await app.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
    const task = (await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Explain the repository", mode: "supervised" } })).json().task;
    const unconfiguredProvider = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "openai", modelId: "test-model" } });
    expect(unconfiguredProvider.statusCode).toBe(400); expect(unconfiguredProvider.body).toContain("not configured");
    writeFileSync(join(directory, ".env.test"), "TOKEN=do-not-read");
    const secretRead = await app.inject({ method: "POST", url: "/api/files/read", payload: { projectId: project.id, path: ".env.test" } });
    expect(secretRead.statusCode).toBe(400); expect(secretRead.body).not.toContain("do-not-read");
    const providers = await app.inject("/api/providers");
    expect(providers.json().providers.map((provider: { id: string }) => provider.id)).toContain("ollama");
    expect(providers.body).not.toContain("test-secret");
    const queuedWrite = await app.inject({ method: "POST", url: "/api/files/write", payload: { taskId: task.id, projectId: project.id, path: "generated.txt", content: "approved content", mode: "supervised" } });
    expect(queuedWrite.statusCode).toBe(202);
    const approval = queuedWrite.json().approval;
    const pendingApprovals = await app.inject(`/api/projects/${project.id}/approvals`);
    expect(pendingApprovals.json().approvals).toContainEqual(expect.objectContaining({ id: approval.id, action: "Write generated.txt", risk: "consequential", operationKind: "filesystem.write" }));
    expect(pendingApprovals.body).not.toContain("approved content");
    const decision = await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/decision`, payload: { approved: true } });
    expect(decision.statusCode).toBe(200); expect(readFileSync(join(directory, "generated.txt"), "utf8")).toBe("approved content");
    const listing = await app.inject({ method: "POST", url: "/api/files/list", payload: { projectId: project.id, path: ".", maxEntries: 1 } });
    expect(listing.statusCode).toBe(200); expect(listing.json().listing.entries).toHaveLength(1); expect(listing.json().listing.truncated).toBe(true);
    const search = await app.inject({ method: "POST", url: "/api/files/search", payload: { projectId: project.id, query: "approved content" } });
    expect(search.statusCode).toBe(200); expect(search.json().search.results).toContainEqual(expect.objectContaining({ path: "generated.txt", line: 1 }));
    const secretSearch = await app.inject({ method: "POST", url: "/api/files/search", payload: { projectId: project.id, query: "do-not-read" } });
    expect(secretSearch.statusCode).toBe(200); expect(secretSearch.json().search.results).toHaveLength(0);
    const traversalSearch = await app.inject({ method: "POST", url: "/api/files/search", payload: { projectId: project.id, path: "../", query: "anything" } });
    expect(traversalSearch.statusCode).toBe(400);
    const excessiveListing = await app.inject({ method: "POST", url: "/api/files/list", payload: { projectId: project.id, maxEntries: 501 } });
    expect(excessiveListing.statusCode).toBe(400);
    const duplicateWrite = await app.inject({ method: "POST", url: "/api/files/write", payload: { taskId: task.id, projectId: project.id, path: "generated.txt", content: "replacement", mode: "autonomous" } });
    expect(duplicateWrite.statusCode).toBe(400);
    symlinkSync("/tmp", join(directory, "outside-link"));
    const symlinkWrite = await app.inject({ method: "POST", url: "/api/files/write", payload: { taskId: task.id, projectId: project.id, path: "outside-link/escape.txt", content: "blocked", mode: "autonomous" } });
    expect(symlinkWrite.statusCode).toBe(400);
    const queuedTerminal = await app.inject({ method: "POST", url: "/api/terminal-sessions", payload: { taskId: task.id, projectId: project.id, executable: "node", args: ["-e", "process.stdout.write('terminal-ok')"], mode: "supervised" } });
    expect(queuedTerminal.statusCode).toBe(202);
    const terminalDecision = await app.inject({ method: "POST", url: `/api/approvals/${queuedTerminal.json().approval.id}/decision`, payload: { approved: true } });
    expect(terminalDecision.statusCode).toBe(200);
    const sessionId = terminalDecision.json().result.session.id;
    await delay(100);
    const terminalSession = await app.inject(`/api/terminal-sessions/${sessionId}`);
    expect(["exited", "failed"]).toContain(terminalSession.json().session.status);
    const run = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/run` });
    expect(run.statusCode).toBe(200); expect(run.json().result.status).toBe("completed");
    const persistedTask = (await app.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((value: { id: string }) => value.id === task.id);
    expect(persistedTask.status).toBe("completed");
    expect(persistedTask.execution).toMatchObject({ provider: "mock", model: "mock", result: { taskId: task.id, status: "completed", summary: expect.stringContaining("Mock provider received") } });
    const conversationMessages = (await app.inject(`/api/conversations/${conversation.id}/messages`)).json().messages;
    expect(conversationMessages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant"]);
    expect(conversationMessages[1].content).toContain("Mock provider received");
    expect((await app.inject(`/api/projects/${project.id}/conversations`)).json().conversations).toContainEqual(expect.objectContaining({ id: conversation.id }));
    expect((await app.inject(`/api/projects/${project.id}/usage`)).json().usage).toMatchObject({ requests: 1, outputTokens: 16, estimatedCostUsd: 0, unknownCostRequests: 0 });
    const followup = (await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Now summarize the next step" } })).json().task;
    const followupRun = await app.inject({ method: "POST", url: `/api/tasks/${followup.id}/run`, payload: { providerId: "mock" } });
    expect(followupRun.statusCode).toBe(200);
    const multiTurnMessages = (await app.inject(`/api/conversations/${conversation.id}/messages`)).json().messages;
    expect(multiTurnMessages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("supports project memory CRUD and rejects credential-like values", async () => {
    const project = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "memory-test", rootPath: directory } })).json().project;
    const created = await app.inject({ method: "POST", url: `/api/projects/${project.id}/memory`, payload: { kind: "fact", content: "The service stores local tasks in SQLite." } });
    expect(created.statusCode).toBe(201);
    const memoryId = created.json().memory.id;
    const rejectedSecret = await app.inject({ method: "POST", url: `/api/projects/${project.id}/memory`, payload: { kind: "fact", content: "OPENAI_API_KEY=sk-example-secret-value" } });
    expect(rejectedSecret.statusCode).toBe(400);
    const updated = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/memory/${memoryId}`, payload: { kind: "decision", content: "SQLite remains the local persistence layer." } });
    expect(updated.statusCode).toBe(200); expect(updated.json().memory.kind).toBe("decision");
    expect((await app.inject(`/api/projects/${project.id}/memory`)).json().memories).toContainEqual(expect.objectContaining({ id: memoryId, content: "SQLite remains the local persistence layer." }));
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${project.id}/memory/${memoryId}` })).statusCode).toBe(200);
    expect((await app.inject(`/api/projects/${project.id}/memory`)).json().memories).toHaveLength(0);
    for (const content of ["password: hunter2", "AKIAIOSFODNN7EXAMPLE", "ghp_abcdefghijklmnopqrstuvwxyz012345", "-----BEGIN OPENSSH PRIVATE KEY-----"]) {
      expect((await app.inject({ method: "POST", url: `/api/projects/${project.id}/memory`, payload: { kind: "fact", content } })).statusCode).toBe(400);
    }
  });

  it("ranks memory by exact token overlap and filters legacy credential-like notes", () => {
    const memoryDatabase = new DatabaseService(`file:${join(directory, "memory-retrieval.db")}`);
    try {
      const project = memoryDatabase.createProject("memory-ranking", directory);
      memoryDatabase.createProjectMemory(project.id, "fact", "The task API uses SQLite storage.");
      memoryDatabase.createProjectMemory(project.id, "fact", "Tasking endpoints are documented separately.");
      memoryDatabase.createProjectMemory(project.id, "decision", "API_KEY=legacy-secret-value stored in an old note.");
      const results = memoryDatabase.findRelevantProjectMemory(project.id, "task API");
      expect(results.map((note) => note.content)).toEqual(["The task API uses SQLite storage."]);
      expect(memoryDatabase.findRelevantProjectMemory(project.id, "task API", 100)).toHaveLength(1);
    } finally { memoryDatabase.close(); }
  });

  it("keeps manual TODOs separate from execution task state", async () => {
    const project = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "todo-test", rootPath: directory } })).json().project;
    const created = await app.inject({ method: "POST", url: `/api/projects/${project.id}/todos`, payload: { title: "Review generated API", description: "Human-owned follow-up", priority: 8, acceptanceCriteria: ["Review behavior"] } });
    expect(created.statusCode).toBe(201);
    const todoId = created.json().todo.id;
    const conversation = (await app.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
    const task = (await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Explain a file" } })).json().task;
    await app.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "mock" } });
    const listed = (await app.inject(`/api/projects/${project.id}/todos`)).json().todos;
    expect(listed).toContainEqual(expect.objectContaining({ id: todoId, status: "open", priority: 8 }));
    const completed = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/todos/${todoId}`, payload: { title: "Review generated API", description: "Done", priority: 8, acceptanceCriteria: ["Review behavior"], status: "completed" } });
    expect(completed.json().todo.status).toBe("completed");
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${project.id}/todos/${todoId}` })).statusCode).toBe(200);
  });

  it("recovers persisted running tasks and terminal sessions after a server restart", async () => {
    const databaseUrl = `file:${join(directory, "recovery.db")}`;
    const initialDatabase = new DatabaseService(databaseUrl);
    const project = initialDatabase.createProject("recovery-test", directory);
    const task = initialDatabase.createTask({ projectId: project.id, title: "Interrupted task", description: "Must report interruption", role: "backend", dependencies: [], acceptanceCriteria: [], status: "running", priority: 0 });
    const waitingTask = initialDatabase.createTask({ projectId: project.id, title: "Interrupted approval", description: "Approval cannot survive restart", role: "backend", dependencies: [], acceptanceCriteria: [], status: "waiting_for_approval", priority: 0 });
    const staleApproval = initialDatabase.createFilesystemApproval(waitingTask.id, "Agent requests write recovery.txt", JSON.stringify({ source: "agent-tool", request: { taskId: waitingTask.id, projectId: project.id, path: "recovery.txt", content: "stale", overwrite: false, mode: "ask-first" } }));
    const session = initialDatabase.createTerminalSession({ projectId: project.id, taskId: task.id, workingDirectory: directory, executable: "node", args: ["long-running"] });
    initialDatabase.close();
    const recoveryApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: databaseUrl, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 3, MAX_TOOL_STEPS_PER_TASK: 40, MAX_RETRIES_PER_TASK: 3 });
    try {
      const tasks = (await recoveryApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks;
      expect(tasks.find((value: { id: string }) => value.id === task.id)).toMatchObject({ status: "failed", execution: { result: { status: "failed", summary: "Task was interrupted when the server stopped." } } });
      expect(tasks.find((value: { id: string }) => value.id === waitingTask.id).status).toBe("failed");
      expect((await recoveryApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals).toHaveLength(0);
      const staleDecision = await recoveryApp.inject({ method: "POST", url: `/api/approvals/${staleApproval.id}/decision`, payload: { approved: true } });
      expect(staleDecision.statusCode).toBe(409);
      expect(existsSync(join(directory, "recovery.txt"))).toBe(false);
      const recoveredSession = (await recoveryApp.inject(`/api/terminal-sessions/${session.id}`)).json().session;
      expect(recoveredSession.status).toBe("failed");
      expect(recoveredSession.output).toContain("Session was interrupted");
    } finally {
      await recoveryApp.close();
    }
  });

  it("holds dependent tasks until prerequisites complete", async () => {
    const project = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "dependency-test", rootPath: directory } })).json().project;
    const conversation = (await app.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
    const prerequisite = (await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Prepare the foundation" } })).json().task;
    const dependentResponse = await app.inject({ method: "POST", url: `/api/projects/${project.id}/tasks`, payload: { title: "Build on the foundation", description: "Wait for the prerequisite", dependencies: [prerequisite.id] } });
    expect(dependentResponse.statusCode).toBe(201);
    const dependent = dependentResponse.json().task;
    expect(dependent.status).toBe("pending");
    const composerDependent = (await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Implement the frontend after setup", role: "frontend", dependencies: [prerequisite.id] } })).json().task;
    expect(composerDependent).toMatchObject({ role: "frontend", status: "pending", dependencies: [prerequisite.id] });
    const projectTasks = (await app.inject(`/api/projects/${project.id}/tasks`)).json().tasks;
    expect(projectTasks.find((task: { id: string }) => task.id === dependent.id).dependencies).toEqual([prerequisite.id]);
    expect(projectTasks.find((task: { id: string }) => task.id === composerDependent.id).dependencies).toEqual([prerequisite.id]);
    const invalidDependency = await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Do not save this", dependencies: ["task-from-another-project"] } });
    expect(invalidDependency.statusCode).toBe(400);
    const prematureRun = await app.inject({ method: "POST", url: `/api/tasks/${dependent.id}/run`, payload: { providerId: "mock" } });
    expect(prematureRun.statusCode).toBe(409);
    expect(prematureRun.json().dependencies).toContain(prerequisite.id);
    const completedPrerequisite = await app.inject({ method: "POST", url: `/api/tasks/${prerequisite.id}/run`, payload: { providerId: "mock" } });
    expect(completedPrerequisite.statusCode).toBe(200);
    const releasedDependent = (await app.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((task: { id: string }) => task.id === dependent.id);
    expect(releasedDependent.status).toBe("ready");
    const releasedComposerTask = (await app.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((task: { id: string }) => task.id === composerDependent.id);
    expect(releasedComposerTask.status).toBe("ready");
    const dependentRun = await app.inject({ method: "POST", url: `/api/tasks/${dependent.id}/run`, payload: { providerId: "mock" } });
    expect(dependentRun.statusCode).toBe(200);
  });

  it("generates and persists a deterministic mock task plan", async () => {
    const project = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "plan-test", rootPath: directory } })).json().project;
    const response = await app.inject({ method: "POST", url: `/api/projects/${project.id}/plan`, payload: { description: "Build a project settings page" } });
    expect(response.statusCode).toBe(201);
    const plan = response.json().plan;
    expect(plan.tasks).toHaveLength(3);
    expect(plan.tasks.map((task: { status: string }) => task.status)).toEqual(["ready", "pending", "pending"]);
    expect(plan.tasks[1].dependencies).toEqual([plan.tasks[0].id]);
    expect(plan.tasks[2].dependencies).toEqual([plan.tasks[1].id]);
    expect(plan.provider).toBe("mock");
    expect((await app.inject(`/api/projects/${project.id}/tasks`)).json().tasks).toHaveLength(3);
  });

  it("runs independent plan tasks concurrently within the configured limit", async () => {
    const adapter = new ConcurrentPlanAdapter((milliseconds) => delay(milliseconds));
    const planApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "parallel-plan.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 2, MAX_TOOL_STEPS_PER_TASK: 40, MAX_RETRIES_PER_TASK: 1 }, undefined, [adapter]);
    try {
      const project = (await planApp.inject({ method: "POST", url: "/api/projects", payload: { name: "parallel-plan", rootPath: directory } })).json().project;
      const generated = await planApp.inject({ method: "POST", url: `/api/projects/${project.id}/plan`, payload: { description: "Implement and verify a dashboard feature", providerId: "ollama", modelId: "test-model" } });
      expect(generated.statusCode).toBe(201);
      const planId = generated.json().plan.id;
      const started = await planApp.inject({ method: "POST", url: `/api/task-plans/${planId}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(started.statusCode).toBe(202);
      const duplicateStart = await planApp.inject({ method: "POST", url: `/api/task-plans/${planId}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(duplicateStart.statusCode).toBe(409);
      expect(duplicateStart.json().error).toContain("already running");
      let state = (await planApp.inject(`/api/task-plans/${planId}`)).json().plan;
      for (let attempt = 0; attempt < 100 && state.tasks.some((task: { status: string }) => !["completed", "failed", "blocked", "cancelled"].includes(task.status)); attempt++) {
        await delay(10);
        state = (await planApp.inject(`/api/task-plans/${planId}`)).json().plan;
      }
      expect(state.tasks.map((task: { status: string }) => task.status)).toEqual(["completed", "completed", "completed", "completed"]);
      expect(adapter.maxConcurrentTaskCalls).toBe(2);
    } finally { await planApp.close(); }
  });

  it("streams task-plan progress as scheduler statuses change", async () => {
    const adapter = new ConcurrentPlanAdapter((milliseconds) => delay(milliseconds));
    const streamApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "plan-events.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 2, MAX_TOOL_STEPS_PER_TASK: 40, MAX_RETRIES_PER_TASK: 1 }, undefined, [adapter]);
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const project = (await streamApp.inject({ method: "POST", url: "/api/projects", payload: { name: "plan-events", rootPath: directory } })).json().project;
      const generated = await streamApp.inject({ method: "POST", url: `/api/projects/${project.id}/plan`, payload: { description: "Implement and verify a dashboard feature", providerId: "ollama", modelId: "test-model" } });
      const planId = generated.json().plan.id as string;
      const address = await streamApp.listen({ host: "127.0.0.1", port: 0 });
      const response = await fetch(`${address}/api/task-plans/${planId}/events`, { signal: controller.signal });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      reader = response.body?.getReader();
      if (!reader) throw new Error("Plan event stream did not provide a response body");
      let buffer = "";
      const readPlanEvent = async () => {
        while (!buffer.includes("\n\n")) {
          const next = await reader?.read();
          if (!next || next.done) throw new Error("Plan event stream ended before a complete event arrived");
          buffer += new TextDecoder().decode(next.value);
        }
        const [event, ...rest] = buffer.split("\n\n");
        buffer = rest.join("\n\n");
        const data = event?.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
        if (!data) throw new Error("Plan progress event did not contain data");
        return JSON.parse(data) as { plan: { tasks: Array<{ status: string }> } };
      };
      const initial = await readPlanEvent();
      expect(initial.plan.tasks.map((task) => task.status)).toEqual(["ready", "ready", "pending", "pending"]);
      const started = await streamApp.inject({ method: "POST", url: `/api/task-plans/${planId}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(started.statusCode).toBe(202);
      let latest = initial;
      for (let attempt = 0; attempt < 20 && latest.plan.tasks.some((task) => task.status !== "completed" && task.status !== "failed" && task.status !== "blocked" && task.status !== "cancelled"); attempt++) {
        latest = await readPlanEvent();
      }
      expect(latest.plan.tasks.map((task) => task.status)).toEqual(["completed", "completed", "completed", "completed"]);
    } finally {
      controller.abort();
      await reader?.cancel().catch(() => undefined);
      await streamApp.close();
    }
  });

  it("persists transient provider retry attempts and returns their count", async () => {
    const databaseUrl = `file:${join(directory, "retry-accounting.db")}`;
    const adapter = new RetryingTestAdapter();
    const retryApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: databaseUrl, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 1, MAX_TOOL_STEPS_PER_TASK: 40, MAX_RETRIES_PER_TASK: 2 }, undefined, [adapter]);
    let taskId = "";
    try {
      const project = (await retryApp.inject({ method: "POST", url: "/api/projects", payload: { name: "retry-accounting", rootPath: directory } })).json().project;
      const conversation = (await retryApp.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
      const task = (await retryApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Retry transient provider errors" } })).json().task;
      taskId = task.id;
      const run = await retryApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(run.statusCode).toBe(200);
      expect(adapter.attempts).toBe(3);
      const savedTask = (await retryApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((value: { id: string }) => value.id === task.id);
      expect(savedTask).toMatchObject({ status: "completed", retryAttempts: 2, execution: { retryAttempts: 2, result: { status: "completed" } } });
    } finally { await retryApp.close(); }
    const reopenedDatabase = new DatabaseService(databaseUrl);
    try { expect(reopenedDatabase.getTaskRetryAttempts(taskId)).toBe(2); expect(reopenedDatabase.getTaskExecution(taskId)?.retryAttempts).toBe(2); }
    finally { reopenedDatabase.close(); }
  });

  it("pauses model-proposed writes for review and resumes only after approval", async () => {
    const adapter = new WriteProposalAdapter([
      { path: "agent-created.ts", content: "export const answer = 42;\n" },
      { path: "agent-rejected.ts", content: "x".repeat(20_050) },
      { path: ".env.agent", content: "API_KEY=not-allowed" },
      { path: "unsafe-secret.txt", content: "API_KEY=not-allowed-value" },
      { path: "agent-race.ts", content: "approved during cancellation race\n" },
      { path: "agent-cancelled.ts", content: "must not be written after cancellation\n" }
    ]);
    const writeApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "agent-write.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 2, MAX_TOOL_STEPS_PER_TASK: 40, MAX_RETRIES_PER_TASK: 1 }, undefined, [adapter]);
    try {
      const project = (await writeApp.inject({ method: "POST", url: "/api/projects", payload: { name: "agent-write", rootPath: directory } })).json().project;
      const conversation = (await writeApp.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
      const task = (await writeApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Create a small source file" } })).json().task;
      const running = writeApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      let pending: Array<{ id: string; preview?: { path: string; content: string; contentTruncated?: boolean; overwrite: boolean } }> = [];
      for (let attempt = 0; attempt < 100 && !pending.length; attempt++) {
        await delay(10);
        pending = (await writeApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals;
      }
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ preview: { path: "agent-created.ts", content: "export const answer = 42;\n", overwrite: false } });
      expect(existsSync(join(directory, "agent-created.ts"))).toBe(false);
      const waitingTask = (await writeApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((value: { id: string }) => value.id === task.id);
      expect(waitingTask.status).toBe("waiting_for_approval");
      const approved = await writeApp.inject({ method: "POST", url: `/api/approvals/${pending[0]?.id}/decision`, payload: { approved: true } });
      expect(approved.statusCode).toBe(200);
      expect(readFileSync(join(directory, "agent-created.ts"), "utf8")).toBe("export const answer = 42;\n");
      const result = await running;
      expect(result.statusCode).toBe(200);
      expect(result.json().result.summary).toContain("Verified tool response");
      expect(adapter.requests).toHaveLength(2);
      expect(adapter.requests[1]?.messages.at(-1)?.content).toContain("bytesWritten");

      const rejectedTask = (await writeApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Propose another source file" } })).json().task;
      const rejectedRun = writeApp.inject({ method: "POST", url: `/api/tasks/${rejectedTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      pending = [];
      for (let attempt = 0; attempt < 100 && !pending.length; attempt++) {
        await delay(10);
        pending = (await writeApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals;
      }
      expect(pending).toHaveLength(1);
      expect(pending[0]?.preview).toMatchObject({ content: "x".repeat(20_000), contentTruncated: true });
      expect(existsSync(join(directory, "agent-rejected.ts"))).toBe(false);
      expect((await writeApp.inject({ method: "POST", url: `/api/approvals/${pending[0]?.id}/decision`, payload: { approved: false } })).statusCode).toBe(200);
      expect((await rejectedRun).statusCode).toBe(200);
      expect(existsSync(join(directory, "agent-rejected.ts"))).toBe(false);

      const unsafeTask = (await writeApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Propose writing a credential file" } })).json().task;
      const unsafeRun = await writeApp.inject({ method: "POST", url: `/api/tasks/${unsafeTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(unsafeRun.statusCode).toBe(200);
      expect(unsafeRun.json().result.summary).toContain("credential or sensitive files are blocked");
      expect((await writeApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals).toHaveLength(0);
      expect(existsSync(join(directory, ".env.agent"))).toBe(false);

      const secretContentTask = (await writeApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Propose content containing a credential" } })).json().task;
      const secretContentRun = await writeApp.inject({ method: "POST", url: `/api/tasks/${secretContentTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(secretContentRun.statusCode).toBe(200);
      expect(secretContentRun.json().result.summary).toContain("credential-like value");
      expect((await writeApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals).toHaveLength(0);
      expect(existsSync(join(directory, "unsafe-secret.txt"))).toBe(false);

      const raceTask = (await writeApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Propose a write while cancellation races" } })).json().task;
      const raceRun = writeApp.inject({ method: "POST", url: `/api/tasks/${raceTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      pending = [];
      for (let attempt = 0; attempt < 100 && !pending.length; attempt++) {
        await delay(10);
        pending = (await writeApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals;
      }
      expect(pending).toHaveLength(1);
      expect(pending[0]?.preview?.content).toBe("approved during cancellation race\n");
      const [raceApproval, racedCancellation] = await Promise.all([
        writeApp.inject({ method: "POST", url: `/api/approvals/${pending[0]?.id}/decision`, payload: { approved: true } }),
        writeApp.inject({ method: "POST", url: `/api/tasks/${raceTask.id}/cancel` })
      ]);
      expect([200, 409]).toContain(racedCancellation.statusCode);
      if (raceApproval.statusCode === 200) {
        expect(readFileSync(join(directory, "agent-race.ts"), "utf8")).toBe("approved during cancellation race\n");
      } else {
        expect(raceApproval.statusCode).toBe(409);
        expect(existsSync(join(directory, "agent-race.ts"))).toBe(false);
      }
      const raceResult = (await raceRun).json();
      expect(raceResult.cancelled || raceResult.result?.status === "completed").toBe(true);

      const cancelledTask = (await writeApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Propose a file then cancel" } })).json().task;
      const cancelledRun = writeApp.inject({ method: "POST", url: `/api/tasks/${cancelledTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      pending = [];
      for (let attempt = 0; attempt < 100 && !pending.length; attempt++) {
        await delay(10);
        pending = (await writeApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals;
      }
      expect(pending).toHaveLength(1);
      expect((await writeApp.inject({ method: "POST", url: `/api/tasks/${cancelledTask.id}/cancel` })).statusCode).toBe(200);
      expect((await cancelledRun).json()).toMatchObject({ cancelled: true, taskId: cancelledTask.id });
      expect((await writeApp.inject(`/api/projects/${project.id}/approvals`)).json().approvals).toHaveLength(0);
      expect(existsSync(join(directory, "agent-cancelled.ts"))).toBe(false);
    } finally { await writeApp.close(); }
  });

  it("rejects malformed or cyclic model plans before persisting task rows", async () => {
    const invalidPlan = JSON.stringify({ summary: "invalid", tasks: [
      { title: "First", description: "First task", role: "architect", dependsOn: [1], acceptanceCriteria: ["Inspect"] },
      { title: "Second", description: "Second task", role: "backend", dependsOn: [0], acceptanceCriteria: ["Implement"] }
    ] });
    const adapter = new PlanResponseAdapter(invalidPlan);
    const planApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "invalid-plan.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 3, MAX_TOOL_STEPS_PER_TASK: 40, MAX_RETRIES_PER_TASK: 3 }, undefined, [adapter]);
    try {
      const project = (await planApp.inject({ method: "POST", url: "/api/projects", payload: { name: "invalid-plan-test", rootPath: directory } })).json().project;
      const response = await planApp.inject({ method: "POST", url: `/api/projects/${project.id}/plan`, payload: { description: "Plan a dependency cycle", providerId: "ollama", modelId: "test-model" } });
      expect(response.statusCode).toBe(502);
      expect(response.body).toContain("invalid task plan");
      expect((await planApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks).toHaveLength(0);
    } finally { await planApp.close(); }
  });

  it("reports read-only Git status for a registered workspace", async (context) => {
    const initialized = spawnSync("git", ["init", "--quiet"], { cwd: directory, encoding: "utf8" });
    if (initialized.error) context.skip(`Git process is unavailable in this environment: ${initialized.error.message}`);
    expect(initialized.status).toBe(0);
    const project = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "git-status-test", rootPath: directory } })).json().project;
    const response = await app.inject(`/api/projects/${project.id}/git/status`);
    expect(response.statusCode).toBe(200);
    expect(response.json().git.branch).toMatch(/(?:main|master)/);
    expect(response.json().git.changes.some((change: { path: string }) => change.path === "generated.txt")).toBe(true);
    expect((await app.inject(`/api/projects/${project.id}/git/history`)).json().history.commits).toEqual([]);
    writeFileSync(join(directory, "git-tracked.txt"), "initial\n");
    writeFileSync(join(directory, ".env.tracked"), "TOKEN=initial-secret\n");
    const staged = spawnSync("git", ["add", "git-tracked.txt"], { cwd: directory, encoding: "utf8" });
    if (staged.error) context.skip(`Git staging is unavailable in this environment: ${staged.error.message}`);
    expect(staged.status).toBe(0);
    const stageSecret = spawnSync("git", ["add", "-f", ".env.tracked"], { cwd: directory, encoding: "utf8" });
    expect(stageSecret.status).toBe(0);
    const initialCommit = spawnSync("git", ["-c", "user.name=PR-0 Test", "-c", "user.email=pr0@example.invalid", "commit", "--quiet", "-m", "initial git integration fixture"], { cwd: directory, encoding: "utf8" });
    expect(initialCommit.status).toBe(0);
    writeFileSync(join(directory, "git-tracked.txt"), "updated\nsecond line\n");
    writeFileSync(join(directory, ".env.tracked"), "TOKEN=changed-secret\n");
    const diffSummary = await app.inject(`/api/projects/${project.id}/git/diff-summary`);
    expect(diffSummary.statusCode).toBe(200);
    expect(diffSummary.json().diff.files).toContainEqual({ path: "git-tracked.txt", added: 2, deleted: 1, staged: false });
    const patch = await app.inject(`/api/projects/${project.id}/git/patch`);
    expect(patch.statusCode).toBe(200);
    expect(patch.json().unstaged.patch).toContain("git-tracked.txt");
    expect(patch.json().unstaged.patch).not.toContain("changed-secret");
    expect(patch.json().unstaged.files).not.toContain(".env.tracked");
    const history = await app.inject(`/api/projects/${project.id}/git/history`);
    expect(history.statusCode).toBe(200);
    expect(history.json().history.commits[0]).toMatchObject({ subject: "initial git integration fixture", author: "PR-0 Test" });
  });

  it("creates clean checkpoints and requires explicit preview-bound rollback", async (context) => {
    const repository = join(directory, "checkpoint-repository");
    mkdirSync(repository, { recursive: true });
    const initialized = spawnSync("git", ["init", "--quiet"], { cwd: repository, encoding: "utf8" });
    if (initialized.error) context.skip(`Git process is unavailable in this environment: ${initialized.error.message}`);
    expect(initialized.status).toBe(0);
    const project = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "checkpoint-test", rootPath: repository } })).json().project;
    writeFileSync(join(repository, "state.txt"), "checkpoint state\n");
    expect(spawnSync("git", ["add", "state.txt"], { cwd: repository, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("git", ["-c", "user.name=PR-0 Test", "-c", "user.email=pr0@example.invalid", "commit", "--quiet", "-m", "checkpoint base"], { cwd: repository, encoding: "utf8" }).status).toBe(0);
    writeFileSync(join(repository, "uncommitted.txt"), "not yet committed\n");
    const dirtyCheckpoint = await app.inject({ method: "POST", url: `/api/projects/${project.id}/git/checkpoints` });
    expect(dirtyCheckpoint.statusCode).toBe(409);
    rmSync(join(repository, "uncommitted.txt"));
    const created = await app.inject({ method: "POST", url: `/api/projects/${project.id}/git/checkpoints` });
    expect(created.statusCode).toBe(201);
    const checkpointId = created.json().checkpoint.id as string;
    expect((await app.inject(`/api/projects/${project.id}/git/checkpoints`)).json().checkpoints.checkpoints).toContainEqual(expect.objectContaining({ id: checkpointId }));
    rmSync(join(repository, "state.txt"));
    writeFileSync(join(repository, ".gitignore"), "state.txt\n");
    expect(spawnSync("git", ["add", "-A"], { cwd: repository, encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("git", ["-c", "user.name=PR-0 Test", "-c", "user.email=pr0@example.invalid", "commit", "--quiet", "-m", "later change"], { cwd: repository, encoding: "utf8" }).status).toBe(0);
    const previewResponse = await app.inject(`/api/projects/${project.id}/git/checkpoints/${checkpointId}/rollback-preview`);
    expect(previewResponse.statusCode).toBe(200);
    const preview = previewResponse.json().preview;
    expect(preview).toMatchObject({ checkpointId });
    expect(preview.branch).toMatch(/(?:main|master)/);
    expect(preview.files).toContain("state.txt");
    expect(preview.commits).toHaveLength(1);
    const stale = await app.inject({ method: "POST", url: `/api/projects/${project.id}/git/checkpoints/${checkpointId}/rollback`, payload: { confirm: true, expectedHead: "0".repeat(40) } });
    expect(stale.statusCode).toBe(409);
    const dirty = spawnSync("git", ["status", "--porcelain=v1"], { cwd: repository, encoding: "utf8" });
    expect(dirty.stdout).toBe("");
    writeFileSync(join(repository, "state.txt"), "ignored user data\n");
    const ignoredCollision = await app.inject({ method: "POST", url: `/api/projects/${project.id}/git/checkpoints/${checkpointId}/rollback`, payload: { confirm: true, expectedHead: preview.currentHead } });
    expect(ignoredCollision.statusCode).toBe(409);
    expect(ignoredCollision.json().error).toContain("ignored data");
    expect(readFileSync(join(repository, "state.txt"), "utf8")).toBe("ignored user data\n");
    rmSync(join(repository, "state.txt"));
    const rolledBack = await app.inject({ method: "POST", url: `/api/projects/${project.id}/git/checkpoints/${checkpointId}/rollback`, payload: { confirm: true, expectedHead: preview.currentHead } });
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.json().rollback.backupRef).toMatch(/^pr0-before-rollback-/);
    expect(readFileSync(join(repository, "state.txt"), "utf8")).toBe("checkpoint state\n");
    expect(spawnSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" }).stdout.trim()).toBe(preview.checkpointHead);
  });

  it("includes persisted conversation history in follow-up model requests", async () => {
    const adapter = new RecordingModelAdapter();
    const conversationApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "history.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 3, MAX_TOOL_STEPS_PER_TASK: 40 }, undefined, [adapter]);
    try {
      const project = (await conversationApp.inject({ method: "POST", url: "/api/projects", payload: { name: "history-test", rootPath: directory } })).json().project;
      const conversation = (await conversationApp.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
      await conversationApp.inject({ method: "POST", url: `/api/projects/${project.id}/memory`, payload: { kind: "fact", content: "The service uses SQLite for local persistence." } });
      await conversationApp.inject({ method: "POST", url: `/api/projects/${project.id}/memory`, payload: { kind: "decision", content: "Dashboard accent color is green." } });
      const firstTask = (await conversationApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Document SQLite persistence" } })).json().task;
      await conversationApp.inject({ method: "POST", url: `/api/tasks/${firstTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      const secondTask = (await conversationApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Follow up on SQLite persistence" } })).json().task;
      await conversationApp.inject({ method: "POST", url: `/api/tasks/${secondTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(adapter.requests[1]?.messages[0]?.content).toContain("The service uses SQLite for local persistence");
      expect(adapter.requests[1]?.messages[0]?.content).not.toContain("Dashboard accent color");
      expect(adapter.requests[1]?.messages.slice(1)).toEqual([
        { role: "user", content: "Document SQLite persistence" },
        { role: "assistant", content: "Response to Document SQLite persistence" },
        { role: "user", content: "Follow up on SQLite persistence" }
      ]);
    } finally {
      await conversationApp.close();
    }
  });

  it("aborts an active provider request and keeps the task cancelled", async () => {
    const adapter = new AbortableTestAdapter();
    const cancellableApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "cancel.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 3, MAX_TOOL_STEPS_PER_TASK: 40 }, undefined, [adapter]);
    try {
      const project = (await cancellableApp.inject({ method: "POST", url: "/api/projects", payload: { name: "cancel-test", rootPath: directory } })).json().project;
      const conversation = (await cancellableApp.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
      const task = (await cancellableApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Wait for cancellation", role: "backend" } })).json().task;
      expect(task.role).toBe("backend");
      const dependent = (await cancellableApp.inject({ method: "POST", url: `/api/projects/${project.id}/tasks`, payload: { title: "Wait on backend", description: "Blocked if backend cancels", dependencies: [task.id] } })).json().task;
      expect(dependent.status).toBe("pending");
      const descendant = (await cancellableApp.inject({ method: "POST", url: `/api/projects/${project.id}/tasks`, payload: { title: "Wait on dependent", description: "Blocked through dependency chain", dependencies: [dependent.id] } })).json().task;
      expect(descendant.status).toBe("pending");
      const run = cancellableApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      await adapter.started;
      const conflictingRun = await cancellableApp.inject({ method: "POST", url: `/api/tasks/${task.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      expect(conflictingRun.statusCode).toBe(409);
      expect(conflictingRun.json().error).toContain("Cannot run a running task");
      expect(adapter.requests[0]?.system).toContain("ROLE: BACKEND ENGINEER");
      const cancellation = await cancellableApp.inject({ method: "POST", url: `/api/tasks/${task.id}/cancel` });
      expect(cancellation.statusCode).toBe(200);
      expect((await run).json()).toMatchObject({ cancelled: true, taskId: task.id });
      const persistedTask = (await cancellableApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((value: { id: string }) => value.id === task.id);
      expect(persistedTask.status).toBe("cancelled");
      const blockedDependent = (await cancellableApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((value: { id: string }) => value.id === dependent.id);
      expect(blockedDependent.status).toBe("blocked");
      const blockedDescendant = (await cancellableApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((value: { id: string }) => value.id === descendant.id);
      expect(blockedDescendant.status).toBe("blocked");
      const lateDependent = (await cancellableApp.inject({ method: "POST", url: `/api/projects/${project.id}/tasks`, payload: { title: "Late dependent", description: "Prerequisite already cancelled", dependencies: [task.id] } })).json().task;
      expect(lateDependent.status).toBe("blocked");
    } finally {
      await cancellableApp.close();
    }
  });

  it("enforces the configured concurrent task limit and frees capacity on cancellation", async () => {
    const adapter = new AbortableTestAdapter();
    const limitedApp = await createApp({ NODE_ENV: "test", HOST: "127.0.0.1", PORT: 0, FRONTEND_ORIGIN: "http://localhost:5173", DATABASE_URL: `file:${join(directory, "limit.db")}`, PR0_WORKSPACE_ROOT: directory, DEFAULT_AGENT_MODE: "supervised", DEFAULT_TASK_TIMEOUT_MS: 10_000, MAX_CONCURRENT_TASKS: 1, MAX_TOOL_STEPS_PER_TASK: 40 }, undefined, [adapter]);
    try {
      const project = (await limitedApp.inject({ method: "POST", url: "/api/projects", payload: { name: "limit-test", rootPath: directory } })).json().project;
      const conversation = (await limitedApp.inject({ method: "POST", url: "/api/conversations", payload: { projectId: project.id } })).json().conversation;
      const firstTask = (await limitedApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Hold one task" } })).json().task;
      const secondTask = (await limitedApp.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { content: "Wait for a slot" } })).json().task;
      const firstRun = limitedApp.inject({ method: "POST", url: `/api/tasks/${firstTask.id}/run`, payload: { providerId: "ollama", modelId: "test-model" } });
      await adapter.started;
      const rejectedRun = await limitedApp.inject({ method: "POST", url: `/api/tasks/${secondTask.id}/run`, payload: { providerId: "mock" } });
      expect(rejectedRun.statusCode).toBe(429);
      expect(rejectedRun.headers["retry-after"]).toBe("1");
      expect((await limitedApp.inject(`/api/projects/${project.id}/tasks`)).json().tasks.find((task: { id: string }) => task.id === secondTask.id).status).toBe("ready");
      expect((await limitedApp.inject({ method: "POST", url: `/api/tasks/${firstTask.id}/cancel` })).statusCode).toBe(200);
      await firstRun;
      const retriedRun = await limitedApp.inject({ method: "POST", url: `/api/tasks/${secondTask.id}/run`, payload: { providerId: "mock" } });
      expect(retriedRun.statusCode).toBe(200);
    } finally {
      await limitedApp.close();
    }
  });
});
