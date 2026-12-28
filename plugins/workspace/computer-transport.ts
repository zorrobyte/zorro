/** The computer is a separate trust domain. Only these two authenticated Unix socket requests exist. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import { isAbsolute } from "node:path";
import type { CommandResult } from "./runner.ts";

export const MAX_REQUEST = 32 * 1024;
const MAX_RESPONSE = 128 * 1024;
export const COMPUTER_PROTOCOL = 1;
export const validComputerKey = (key: unknown): key is string =>
  typeof key === "string" && /^[a-f0-9]{64}$/.test(key);

// Bind the exact request or response to a fresh nonce, direction and protocol. The key is never transmitted.
export const validNonce = (nonce: unknown): nonce is string =>
  typeof nonce === "string" && /^[a-f0-9]{32}$/.test(nonce);
export function proof(key: string, scope: string, nonce: string, body: Buffer): string {
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(
      JSON.stringify([COMPUTER_PROTOCOL, scope, nonce, createHash("sha256").update(body).digest("hex")]),
    )
    .digest("hex");
}
export function matchesProof(actual: unknown, expected: string): boolean {
  return (
    validComputerKey(actual) && timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))
  );
}

type Target = { socket: string; key: string; identity: string };
export function computerTarget(env: NodeJS.ProcessEnv): Target | undefined {
  const socket = env.ZORRO_COMPUTER_SOCKET;
  const key = env.ZORRO_COMPUTER_KEY;
  if (!socket || !isAbsolute(socket) || !validComputerKey(key)) return undefined;
  const identity = createHash("sha256")
    .update(JSON.stringify([socket, key]))
    .digest("hex");
  return { socket, key, identity };
}

export class ComputerTransport {
  readonly target: Target;
  constructor(target: Target) {
    this.target = target;
  }

  private send(path: "/health" | "/run", body: object | undefined, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      if (bytes && bytes.length > MAX_REQUEST) return reject(new Error("Computer request too large."));
      const method = bytes ? "POST" : "GET";
      const nonce = randomBytes(16).toString("hex");
      const call = request(
        {
          socketPath: this.target.socket,
          path,
          method,
          signal,
          agent: false,
          headers: {
            "x-computer-nonce": nonce,
            "x-computer-proof": proof(
              this.target.key,
              `request:${method}:${path}`,
              nonce,
              bytes ?? Buffer.alloc(0),
            ),
            ...(bytes ? { "content-type": "application/json", "content-length": bytes.length } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let length = 0;
          response.on("data", (chunk: Buffer) => {
            length += chunk.length;
            if (length > MAX_RESPONSE) {
              response.destroy(new Error("Computer response too large."));
              return;
            }
            chunks.push(chunk);
          });
          response.once("error", reject);
          response.once("end", () => {
            const payload = Buffer.concat(chunks);
            if (
              !matchesProof(
                response.headers["x-computer-proof"],
                proof(this.target.key, `response:${response.statusCode}`, nonce, payload),
              )
            )
              return reject(new Error("Computer response was not authenticated."));
            if (response.statusCode !== 200) return reject(new Error("Computer refused the request."));
            try {
              resolve(JSON.parse(payload.toString("utf8")));
            } catch {
              reject(new Error("Invalid computer response."));
            }
          });
          response.once("close", () => {
            if (!response.complete) reject(new Error("Computer connection closed."));
          });
        },
      );
      call.once("error", reject);
      call.end(bytes);
    });
  }

  async health(signal: AbortSignal): Promise<boolean> {
    try {
      const response = await this.send(
        "/health",
        undefined,
        AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      );
      return (
        !!response &&
        typeof response === "object" &&
        "protocol" in response &&
        response.protocol === COMPUTER_PROTOCOL
      );
    } catch {
      return false;
    }
  }

  /** Never retries. A lost response after send means the caller must treat completion as uncertain. */
  async run(id: string, command: string, seconds: number, signal: AbortSignal): Promise<CommandResult> {
    const response = await this.send(
      "/run",
      { protocol: COMPUTER_PROTOCOL, id, command, seconds },
      AbortSignal.any([signal, AbortSignal.timeout((seconds + 10) * 1000)]),
    );
    if (!response || typeof response !== "object") throw new Error("Invalid computer result.");
    const value = response as Record<string, unknown>;
    const { ended, exitCode, output, truncated } = value;
    if (
      value.protocol !== COMPUTER_PROTOCOL ||
      value.id !== id ||
      (ended !== "exit" && ended !== "timeout" && ended !== "aborted") ||
      (exitCode !== null &&
        (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)) ||
      typeof output !== "string" ||
      output.length > 16 * 1024 ||
      typeof truncated !== "boolean"
    )
      throw new Error("Invalid computer result.");
    return { ended, exitCode, output, truncated };
  }
}
