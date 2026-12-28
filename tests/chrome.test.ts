/** How the browser tests find Chrome, in temporary folders with made-up programs. No browser is started here. */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Browser, LaunchOptions } from "playwright-core";
import { browserTests, findChrome, type System } from "./chrome.ts";

const MAC = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const LINUX = ["opt/google/chrome/chrome", "usr/bin/google-chrome-stable", "usr/bin/google-chrome"];

function computer(t: TestContext, platform: NodeJS.Platform) {
  const folder = mkdtempSync(join(tmpdir(), "zorro-chrome-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const [root, home] = [join(folder, "root"), join(folder, "home")];
  const system = (override?: string): System => ({
    platform,
    env: override === undefined ? {} : { ZORRO_TEST_CHROME: override },
    home,
    root,
  });
  const install = (path: string, mode = 0o755) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/sh\nexit 1\n");
    chmodSync(path, mode);
    return path;
  };
  return { folder, home, install, root, system };
}

/** Stands in for playwright-core and keeps what it was asked to start. */
function fakePlaywright() {
  const launched: (LaunchOptions | undefined)[] = [];
  const browser = {} as Browser;
  const launch = async (options?: LaunchOptions) => {
    launched.push(options);
    return browser;
  };
  return { browser, launched, load: async () => ({ chromium: { launch } }) };
}
const missing = async () => {
  throw new Error("Cannot find package 'playwright-core'");
};

test("on Linux the installed Chrome is found, the program itself before the commands", (t) => {
  const { install, root, system } = computer(t, "linux");
  assert.equal(findChrome(system()), undefined);
  install(join(root, MAC));
  assert.equal(findChrome(system()), undefined, "that is where a Mac has it");
  for (const place of LINUX.toReversed()) {
    const path = install(join(root, place));
    assert.equal(findChrome(system()), path);
  }
});

test("on a Mac Chrome is found for everyone, and in the owner's own applications", (t) => {
  const { home, install, root, system } = computer(t, "darwin");
  for (const place of LINUX) install(join(root, place));
  assert.equal(findChrome(system()), undefined, "those are the places of Linux");
  const own = install(join(home, MAC));
  assert.equal(findChrome(system()), own);
  const shared = install(join(root, MAC));
  assert.equal(findChrome(system()), shared);
});

test("a folder or a file that cannot be started is not an installed Chrome", (t) => {
  const { install, root, system } = computer(t, "linux");
  mkdirSync(join(root, LINUX[0]!), { recursive: true });
  install(join(root, LINUX[1]!), 0o644);
  assert.equal(findChrome(system()), undefined);
  const command = install(join(root, LINUX[2]!));
  assert.equal(findChrome(system()), command);
});

test("ZORRO_TEST_CHROME comes before the installed Chrome on every system", (t) => {
  for (const platform of ["linux", "darwin", "freebsd"] as const) {
    const { folder, install, root, system } = computer(t, platform);
    for (const place of [MAC, ...LINUX]) install(join(root, place));
    const chromium = install(join(folder, "my browsers/chromium"));
    assert.equal(findChrome(system(chromium)), chromium);
    const link = join(folder, "chrome");
    symlinkSync(chromium, link);
    assert.equal(findChrome(system(link)), link);
  }
});

test("a ZORRO_TEST_CHROME that cannot work is an error, also with Chrome installed", async (t) => {
  const { folder, install, root, system } = computer(t, "linux");
  install(join(root, LINUX[0]!));
  const { launched, load } = fakePlaywright();
  for (const [chosen, reason] of [
    ["", "is not an absolute path"],
    ["chrome", "is not an absolute path"],
    [join(folder, "nowhere"), "does not exist or cannot be read"],
    [folder, "is not a file"],
    [install(join(folder, "notes.txt"), 0o644), "is not executable"],
  ] as const) {
    const message =
      `ZORRO_TEST_CHROME=${JSON.stringify(chosen)} ${reason}. Set it to the absolute path of a Chrome or Chromium ` +
      "program, or unset it to use the installed Google Chrome.";
    assert.throws(() => findChrome(system(chosen)), { message });
    await assert.rejects(browserTests(system(chosen), load), { message });
  }
  assert.deepEqual(launched, []);
});

test("without Chrome or playwright-core the browser tests are skipped and start nothing", async (t) => {
  const { install, root, system } = computer(t, "linux");
  const { launched, load } = fakePlaywright();
  const noChrome = await browserTests(system(), load);
  assert.equal(noChrome.skip, "Google Chrome is not installed, and ZORRO_TEST_CHROME is not set");
  await assert.rejects(noChrome.launch(), /Google Chrome is not installed/);
  assert.deepEqual(launched, []);

  install(join(root, LINUX[0]!));
  const noPlaywright = await browserTests(system(), missing);
  assert.equal(noPlaywright.skip, "playwright-core is not installed");
  await assert.rejects(noPlaywright.launch(), /playwright-core is not installed/);
});

test("with ZORRO_TEST_CHROME a missing playwright-core is an error too", async (t) => {
  const { folder, install, system } = computer(t, "linux");
  const chromium = install(join(folder, "chromium"));
  await assert.rejects(browserTests(system(chromium), missing), {
    message: "ZORRO_TEST_CHROME is set, but playwright-core cannot be loaded. Run npm install.",
  });
});

test("the browser starts in its sandbox, without a window or a way to other computers", async (t) => {
  const { folder, install, system } = computer(t, "linux");
  const chromium = install(join(folder, "chromium"));
  const { browser, launched, load } = fakePlaywright();
  const { launch, skip } = await browserTests(system(chromium), load);
  assert.equal(skip, false);
  assert.deepEqual(launched, [], "not before a test asks for it");
  assert.equal(await launch(), browser);
  assert.deepEqual(launched, [
    {
      executablePath: chromium,
      headless: true,
      chromiumSandbox: true,
      args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
    },
  ]);
});
