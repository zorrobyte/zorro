import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { inflateSync } from "node:zlib";
import { encodePng, icnsProblems, makeIcns } from "../scripts/icns.ts";
import {
  appInfo,
  helperId,
  infoProblems,
  packageMac,
  payloadProblems,
  type Run,
  signatureProblems,
  verifyApp,
} from "../scripts/package-mac.ts";

const DESKTOP = dirname(import.meta.dirname);
const SIGNED = "Identifier=dev.zorro.desktop\nFormat=app bundle with Mach-O thin (arm64)\nSignature=adhoc\n";
const blank = (size: number) => ({ width: size, height: size, data: Buffer.alloc(size * size * 4) });
const ICON = makeIcns(blank);

function put(path: string, content: string | Buffer = ""): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A desktop folder with a stand-in for Electron. Its Info.plist files hold JSON, which the stand-in for plutil passes on. */
function project(t: TestContext): string {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "zorro-package-")));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  put(join(project, "LICENSE"), "Zorro MIT");
  const root = join(project, "desktop");
  put(
    join(root, "package.json"),
    JSON.stringify({
      name: "zorro-desktop",
      productName: "Zorro",
      version: "1.2.3",
      type: "module",
      main: "dist/main.js",
      scripts: { start: "electron ." },
      devDependencies: { electron: "45.2.1" },
    }),
  );
  put(join(root, "NOTICE.md"), "notice");
  put(join(root, "settings.json"), "private");
  put(join(root, "dist", "gone.js"), "old");
  const electron = join(root, "node_modules", "electron", "dist");
  put(join(electron, "version"), "45.2.1");
  put(join(electron, "LICENSE"), "electron license");
  put(join(electron, "LICENSES.chromium.html"), "chromium licenses");
  const contents = join(electron, "Electron.app", "Contents");
  put(join(contents, "Info.plist"), JSON.stringify({ CFBundleExecutable: "Electron", NSCameraUsageDescription: "Camera" }));
  put(join(contents, "MacOS", "Electron"), "binary");
  put(join(contents, "Resources", "default_app.asar"), "demo");
  put(join(contents, "Resources", "electron.icns"), "electron icon");
  put(join(contents, "Frameworks", "Electron Helper (GPU).app", "Contents", "Info.plist"), JSON.stringify({ LSUIElement: true }));
  return root;
}

/** Does with plain files what the real tools do. */
function tools(calls: string[] = [], details = SIGNED): Run {
  return (command, args, input) => {
    const last = args.at(-1)!;
    let stdout = "";
    let stderr = "";
    if (command === process.execPath) {
      calls.push("compile");
      put(join(last, "main.js"), "main");
      put(join(last, "window-state.js"), "window");
    } else {
      calls.push(`${basename(command)} ${args[0]}`);
      if (command === "/usr/bin/ditto") cpSync(args.at(-2)!, last, { recursive: true });
      else if (command === "/usr/bin/plutil" && last === "-") writeFileSync(args.at(-2)!, input!);
      else if (command === "/usr/bin/plutil") stdout = readFileSync(last, "utf8");
      else if (command !== "/usr/bin/codesign") assert.fail(`unexpected tool ${command}`);
      else if (args[0] === "--display") stderr = details;
    }
    return { stdout, stderr };
  };
}

test("a picture becomes a PNG with red first and plain colours", () => {
  // Blue, green, red, alpha: one solid pixel, and one at half strength.
  const png = encodePng({ width: 2, height: 1, data: Buffer.from([0x21, 0x3a, 0xab, 255, 0, 64, 128, 128]) });
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2, 1]);
  const at = png.indexOf("IDAT");
  const rows = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
  assert.deepEqual([...rows], [0, 0xab, 0x3a, 0x21, 255, 255, 128, 0, 128]);
});

test("the icon has every size, is the same each time, and damage is noticed", () => {
  assert.deepEqual(icnsProblems(ICON), []);
  assert.ok(makeIcns(blank).equals(ICON));
  assert.equal(icnsProblems(ICON.subarray(0, -1)).length, 1);
  assert.equal(icnsProblems(Buffer.from("<svg/>")).length, 1);
  assert.equal(icnsProblems(makeIcns((size) => blank(size === 1024 ? 512 : size))).length, 1);
});

test("the app asks for the microphone and no other device", () => {
  const info = appInfo(
    { LSMinimumSystemVersion: "13.0", CFBundleIconName: "Electron", NSCameraUsageDescription: "a", NSMicrophoneUsageDescription: "b" },
    "1.2.3",
  );
  assert.deepEqual(info, {
    LSMinimumSystemVersion: "13.0",
    CFBundleDisplayName: "Zorro",
    CFBundleExecutable: "Zorro",
    CFBundleIconFile: "Zorro.icns",
    CFBundleIdentifier: "dev.zorro.desktop",
    CFBundleName: "Zorro",
    CFBundleShortVersionString: "1.2.3",
    CFBundleVersion: "1.2.3",
    NSMicrophoneUsageDescription: "Zorro uses the microphone when you start dictation or a voice call.",
  });
  assert.deepEqual(infoProblems(info, "1.2.3"), []);
  assert.equal(infoProblems(info, "1.2.4").length, 2);
  assert.deepEqual(infoProblems({ ...info, NSCameraUsageDescription: "a" }, "1.2.3"), ["Info.plist has NSCameraUsageDescription"]);
});

test("helpers get names of their own, and only our ad-hoc signature passes", () => {
  assert.equal(helperId("Electron Helper.app"), "dev.zorro.desktop.helper");
  assert.equal(helperId("Electron Helper (Renderer).app"), "dev.zorro.desktop.helper.Renderer");
  assert.deepEqual(signatureProblems(SIGNED), []);
  assert.equal(signatureProblems("Identifier=dev.zorro.desktop.other\nSignature=adhoc\n").length, 1);
  assert.equal(signatureProblems("Identifier=dev.zorro.desktop\nAuthority=Someone\n").length, 1);
});

test("the app holds compiled code and a short package.json, and nothing left over", (t) => {
  const root = project(t);
  const calls: string[] = [];
  const app = packageMac(root, () => ICON, tools(calls));
  assert.equal(app, join(root, "dist", "mac", "Zorro.app"));
  assert.deepEqual(readdirSync(dirname(app)), ["Zorro.app"]);

  const resources = join(app, "Contents", "Resources");
  assert.deepEqual(readdirSync(resources).sort(), ["Zorro.icns", "app", "licenses"]);
  assert.equal(readFileSync(join(resources, "licenses", "LICENSE.zorro.txt"), "utf8"), "Zorro MIT");
  assert.equal(readFileSync(join(resources, "licenses", "NOTICE.md"), "utf8"), "notice");
  assert.deepEqual(readdirSync(join(resources, "app")).sort(), ["dist", "package.json"]);
  assert.deepEqual(readdirSync(join(resources, "app", "dist")).sort(), ["main.js", "window-state.js"]);
  assert.deepEqual(JSON.parse(readFileSync(join(resources, "app", "package.json"), "utf8")), {
    name: "zorro-desktop",
    productName: "Zorro",
    version: "1.2.3",
    type: "module",
    main: "dist/main.js",
  });
  assert.deepEqual(readdirSync(join(app, "Contents", "MacOS")), ["Zorro"]);
  const helper = join(app, "Contents", "Frameworks", "Electron Helper (GPU).app", "Contents", "Info.plist");
  assert.deepEqual(JSON.parse(readFileSync(helper, "utf8")), { LSUIElement: true, CFBundleIdentifier: "dev.zorro.desktop.helper.GPU" });
  // Nothing may change after the signature: only checks follow it.
  assert.deepEqual(calls.slice(calls.indexOf("codesign --force")), [
    "codesign --force",
    "codesign --verify",
    "codesign --display",
    "plutil -convert",
  ]);
  // Electron's own copy stays as it was.
  assert.ok(existsSync(join(root, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")));
});

test("an app that is already there is never replaced", (t) => {
  const root = project(t);
  const kept = join(root, "dist", "mac", "Zorro.app", "mine");
  put(kept, "mine");
  const calls: string[] = [];
  assert.throws(() => packageMac(root, () => ICON, tools(calls)), /already exists/);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(kept, "utf8"), "mine");
});

test("a failed run leaves no app and no staging folder", (t) => {
  const root = project(t);
  assert.throws(() => packageMac(root, () => ICON, tools([], "Identifier=Electron\nSignature=adhoc\n")), /does not say Identifier/);
  assert.deepEqual(readdirSync(join(root, "dist", "mac")), []);
  assert.equal(readFileSync(join(root, "dist", "gone.js"), "utf8"), "old");
});

test("a link can't lead the output elsewhere", (t) => {
  const root = project(t);
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(root, "dist", "mac"));
  assert.throws(() => packageMac(root, () => ICON, tools()), /not a link/);
  assert.deepEqual(readdirSync(join(root, "elsewhere")), []);
});

test("only the exact Electron that package.json names is used", (t) => {
  const root = project(t);
  const version = join(root, "node_modules", "electron", "dist", "version");
  writeFileSync(version, "45.2.0");
  assert.throws(() => packageMac(root, () => ICON, tools()), /45\.2\.1 is needed, but 45\.2\.0/);
  rmSync(version);
  assert.throws(() => packageMac(root, () => ICON, tools()), /not downloaded/);
  const real = JSON.parse(readFileSync(join(DESKTOP, "package.json"), "utf8"));
  assert.equal(real.devDependencies.electron, "45.2.1");
});

test("verifying finds a lost license notice", (t) => {
  const app = packageMac(project(t), () => ICON, tools());
  put(join(app, "Contents", "Resources", "licenses", "NOTICE.md"), "");
  assert.throws(() => verifyApp(app, tools()), /empty license file: NOTICE\.md/);
});

test("verifying finds a license that is missing, a link, a folder or a replaced folder", (t) => {
  const root = project(t);
  const app = packageMac(root, () => ICON, tools());
  const licenses = join(app, "Contents", "Resources", "licenses");
  rmSync(join(licenses, "NOTICE.md"));
  assert.throws(() => verifyApp(app, tools()), /missing license file: NOTICE\.md/);
  put(join(licenses, "NOTICE.md"), "notice");

  const electronLicense = join(licenses, "LICENSE.electron.txt");
  rmSync(electronLicense);
  symlinkSync(join(root, "package.json"), electronLicense);
  assert.throws(() => verifyApp(app, tools()), /not a plain file: LICENSE\.electron\.txt/);
  rmSync(electronLicense);
  mkdirSync(electronLicense);
  assert.throws(() => verifyApp(app, tools()), /not a plain file: LICENSE\.electron\.txt/);
  rmSync(electronLicense, { recursive: true });

  const real = join(root, "real-licenses");
  mkdirSync(real);
  rmSync(licenses, { recursive: true });
  symlinkSync(real, licenses);
  assert.throws(() => verifyApp(app, tools()), /expected a licenses directory/);
});

test("verifying finds a secret, a package or a link inside the app", (t) => {
  const app = packageMac(project(t), () => ICON, tools());
  verifyApp(app, tools());
  const payload = join(app, "Contents", "Resources", "app");
  put(join(payload, "secrets.env"), "TOKEN=x");
  put(join(payload, "node_modules", "left", "index.js"));
  symlinkSync("main.js", join(payload, "dist", "link.js"));
  const problems = payloadProblems(payload).join("\n");
  for (const path of ["secrets.env", "node_modules", "dist/link.js"]) assert.ok(problems.includes(path), path);
  assert.throws(() => verifyApp(app, tools()), /secrets\.env/);
});
