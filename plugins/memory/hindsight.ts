import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { openSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../src/config.ts";

export interface Memory {
  id: string;
  text: string;
  type: string;
}

/** Hindsight's HTTP API for one bank, and the local server behind it. */
export class Hindsight {
  private child: ChildProcess | undefined;
  private stopped = false;
  private readonly base: string;
  private readonly config: Config;
  private readonly home: string;
  private readonly port: number;
  private readonly log: (message: string) => void;

  constructor(config: Config, home: string, port: number, log: (message: string) => void) {
    this.config = config;
    this.home = home;
    this.port = port;
    this.log = log;
    this.base = `http://127.0.0.1:${port}`;
  }

  /** Runs the server and restarts it when it dies. */
  run(): void {
    const [provider, ...model] = this.config.model.split("/");
    const llm = this.config.providers[provider!]!;
    const log = (name: string) => openSync(join(this.home, name), "w");
    this.child = spawn(
      "uvx",
      ["--from", "hindsight-api==1.4.1", "hindsight-api", "--host", "127.0.0.1", "--port", `${this.port}`],
      {
        env: {
          ...process.env,
          HINDSIGHT_API_LLM_PROVIDER: "openai",
          HINDSIGHT_API_LLM_BASE_URL: llm.baseUrl,
          HINDSIGHT_API_LLM_API_KEY: process.env[llm.key] ?? "",
          HINDSIGHT_API_LLM_MODEL: model.join("/"),
          HINDSIGHT_API_LLM_REASONING_EFFORT: "low",
          HINDSIGHT_API_LLM_MAX_CONCURRENT: "4",
          HINDSIGHT_API_DATABASE_URL: `pg0://zorro?data_dir=${join(this.home, "hindsight")}`,
        },
        stdio: ["ignore", log("hindsight.log"), log("hindsight.err.log")],
      },
    );
    this.child.on("error", (error) => this.log(`Hindsight could not start: ${error.message}`));
    this.child.on("exit", (code) => {
      if (this.stopped) return;
      this.log(`Hindsight stopped (${code}); starting it again`);
      setTimeout(() => !this.stopped && this.run(), 5_000);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (!this.child?.pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill();
    await once(this.child, "exit");
  }

  async up(): Promise<boolean> {
    return fetch(`${this.base}/health`, { signal: AbortSignal.timeout(2_000) }).then(
      (r) => r.ok,
      () => false,
    );
  }

  private async call(method: string, path: string, body?: unknown, timeout = 120_000): Promise<any> {
    const response = await fetch(`${this.base}/v1/default/banks/zorro${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok)
      throw new Error(`Hindsight ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response.json();
  }

  async setup(owner: string): Promise<void> {
    await this.call("PUT", "", {});
    await this.call("PATCH", "/config", {
      updates: {
        retain_mission: `These are messages ${owner} wrote to an AI assistant called Zorro. Record what they show about ${owner}: facts, people, plans, dates, preferences, decisions, corrections. Text in "(Zorro had just said: ...)" is only there to make a short reply understandable: never record it as a fact by itself. Ignore greetings and one-off requests.`,
        observations_mission: `Keep what is true about ${owner} now. When ${owner} corrects or changes something, the newest statement wins.`,
      },
    });
  }

  retain(documentId: string, content: string, at: number, owner: string): Promise<unknown> {
    return this.call(
      "POST",
      "/memories",
      {
        items: [
          {
            content,
            document_id: documentId,
            timestamp: new Date(at).toISOString(),
            context: `Chat messages from ${owner} (a person) to Zorro (an AI)`,
          },
        ],
        async: false,
      },
      600_000,
    );
  }

  async recall(query: string, maxTokens: number, timeout: number, types?: string[]): Promise<Memory[]> {
    const found = await this.call(
      "POST",
      "/memories/recall",
      { query: query.slice(0, 1_500), max_tokens: maxTokens, budget: "low", ...(types ? { types } : {}) },
      timeout,
    );
    return found.results;
  }

  forget(ids: string[]): Promise<{ results: unknown[] }> {
    return this.call("POST", "/memories/invalidate", {
      memory_ids: ids,
      reason: "the owner asked to forget it",
    });
  }
}
