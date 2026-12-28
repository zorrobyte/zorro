/**
 * The one place that knows where Chrome is and how the browser tests start it, on macOS and Linux.
 *
 * ZORRO_TEST_CHROME=/absolute/path/to/chrome picks the program, which may be a Chromium. Without it the installed
 * Google Chrome is used, and without that or playwright-core the browser tests are skipped. Whoever sets the variable
 * wants the tests to run, so then nothing is skipped: what is missing is an error.
 */
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Browser, BrowserType, Page } from "playwright-core";

/** The desk renders its mobile link before the desktop rail loads. Wait for the visible one. */
export const chatLink = (page: Page) => page.locator('a[href="/"]:visible').first();

const OVERRIDE = "ZORRO_TEST_CHROME";
const MAC = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Where the packages of Google put it, and the commands that other packages have for it. */
const LINUX = ["opt/google/chrome/chrome", "usr/bin/google-chrome-stable", "usr/bin/google-chrome"];

/** What the search depends on. */
export interface System {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  root: string;
}
interface Playwright {
  chromium: Pick<BrowserType, "launch">;
}

const thisComputer = (): System => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  root: "/",
});

/** Why the path is not a program that can be started, if so. */
function problem(path: string): string | undefined {
  if (!isAbsolute(path)) return "is not an absolute path";
  try {
    if (!statSync(path).isFile()) return "is not a file";
  } catch {
    return "does not exist or cannot be read";
  }
  try {
    accessSync(path, constants.X_OK);
  } catch {
    return "is not executable";
  }
  return undefined;
}

/** The program to test with, or nothing when none is installed. Throws when the owner chose one that cannot work. */
export function findChrome({ platform, env, home, root }: System = thisComputer()): string | undefined {
  const chosen = env[OVERRIDE];
  if (chosen !== undefined) {
    const wrong = problem(chosen);
    if (!wrong) return chosen;
    throw new Error(
      `${OVERRIDE}=${JSON.stringify(chosen)} ${wrong}. Set it to the absolute path of a Chrome or Chromium program, ` +
        "or unset it to use the installed Google Chrome.",
    );
  }
  const places =
    platform === "darwin"
      ? [join(root, MAC), join(home, MAC)]
      : platform === "linux"
        ? LINUX.map((path) => join(root, path))
        : [];
  return places.find((path) => !problem(path));
}

/** Whether browser tests are skipped, and why, and what starts a browser with an empty profile of its own. */
export async function browserTests(
  system: System = thisComputer(),
  load: () => Promise<Playwright> = () => import("playwright-core"),
): Promise<{ skip: string | false; launch: () => Promise<Browser> }> {
  const skipped = (skip: string) => ({
    skip,
    launch: async () => {
      throw new Error(skip);
    },
  });
  const executablePath = findChrome(system);
  if (!executablePath) return skipped(`Google Chrome is not installed, and ${OVERRIDE} is not set`);
  let playwright: Playwright;
  try {
    playwright = await load();
  } catch (cause) {
    if (system.env[OVERRIDE] === undefined) return skipped("playwright-core is not installed");
    throw new Error(`${OVERRIDE} is set, but playwright-core cannot be loaded. Run npm install.`, { cause });
  }
  return {
    skip: false,
    launch: () =>
      playwright.chromium.launch({
        executablePath,
        headless: true,
        chromiumSandbox: true,
        // Only this computer can be reached.
        args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
      }),
  };
}
