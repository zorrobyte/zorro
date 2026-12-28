import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../src/config.ts";

export interface Memory {
  id: string;
  text: string;
  type: string;
  /** When the owner said it, and the document it was learned from. Not every fact has them. */
  mentioned_at?: string | null;
  document_id?: string | null;
}

/** Hindsight's HTTP API for one bank, and the local server behind it. */
export class Hindsight {
  private child: ChildProcess | undefined;
  private readonly shutdown = new AbortController();
  private restart: ReturnType<typeof setTimeout> | undefined;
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
    const stdout = openSync(join(this.home, "hindsight.log"), "w");
    let stderr: number | undefined;
    try {
      stderr = openSync(join(this.home, "hindsight.err.log"), "w");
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
            HINDSIGHT_API_DATABASE_URL: `pg0://zorro?data_dir=${join(this.home, "hindsight")}`,
          },
          stdio: ["ignore", stdout, stderr],
        },
      );
    } finally {
      closeSync(stdout);
      if (stderr !== undefined) closeSync(stderr);
    }
    this.child.on("error", (error) => this.log(`Hindsight could not start: ${error.message}`));
    this.child.on("close", (code) => {
      if (this.shutdown.signal.aborted) return;
      this.log(`Hindsight stopped (${code}); starting it again`);
      this.restart = setTimeout(() => this.run(), 5_000);
    });
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    clearTimeout(this.restart);
    if (!this.child?.pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill();
    await once(this.child, "exit");
  }

  async up(): Promise<boolean> {
    return fetch(`${this.base}/health`, { signal: this.signal(2_000) }).then(
      (r) => r.ok,
      () => false,
    );
  }

  private signal(timeout: number): AbortSignal {
    return AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(timeout)]);
  }

  private async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    timeout = 120_000,
  ): Promise<T> {
    const response = await fetch(`${this.base}/v1/default/banks/zorro${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: this.signal(timeout),
    });
    if (!response.ok)
      throw new Error(`Hindsight ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response.json();
  }

  async setup(owner: string): Promise<void> {
    await this.call("PUT", "", {});
    await this.call("PATCH", "/config", {
      updates: {
        retain_mission: `These are messages ${owner} wrote to an AI assistant called Zorro. Record what they show about ${owner}: facts, people, plans, dates, preferences, decisions, corrections. Text in "(Zorro had just said: ...)" is only there to make a short reply understandable: never record it as a fact by itself. "[quoted text left out]" marks where ${owner} quoted someone else. Ignore greetings, role play and one-off requests.`,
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
    const found = await this.call<{ results: Memory[] }>(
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
