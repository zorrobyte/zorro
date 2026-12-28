/** The plugin's part of config.yaml. */
import { isAbsolute } from "node:path";

export type Settings = {
  executable: string;
  blockedHosts: string[];
  maxSteps: number;
  approvalMinutes: number;
};

/** The settings, or why the browser stays off. A mistake here must not keep the rest of Zorro from starting. */
export function readSettings(options: Record<string, unknown>): Settings | { problem: string } {
  if (options.enabled !== true)
    return {
      problem:
        "The browser is switched off. Set plugins.computer.enabled and plugins.computer.executable in config.yaml, then restart Zorro.",
    };
  const { executable, blockedHosts = [], maxSteps = 80, approvalMinutes = 30 } = options;
  if (typeof executable !== "string" || !isAbsolute(executable))
    return { problem: "plugins.computer.executable must be the full path of a Chromium program." };
  if (!Array.isArray(blockedHosts) || blockedHosts.some((host) => typeof host !== "string" || !host.trim()))
    return { problem: "plugins.computer.blockedHosts must be a list of host names." };
  if (!Number.isSafeInteger(maxSteps) || (maxSteps as number) < 1)
    return { problem: "plugins.computer.maxSteps must be a positive whole number." };
  if (typeof approvalMinutes !== "number" || !(approvalMinutes > 0 && approvalMinutes <= 24 * 60))
    return { problem: "plugins.computer.approvalMinutes must be between 0 and 1440." };
  const own = process.env.ZORRO_ORIGIN;
  return {
    executable,
    blockedHosts: [
      ...blockedHosts.map((host: string) => host.trim().toLowerCase()),
      // Zorro's own app must not be reachable from the pages it visits.
      ...(own && URL.canParse(own) ? [new URL(own).hostname] : []),
    ],
    maxSteps: maxSteps as number,
    approvalMinutes,
  };
}
