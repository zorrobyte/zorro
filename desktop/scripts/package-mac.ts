/**
 * Makes dist/mac/Zorro.app from the installed Electron, with Apple's own tools and without the network.
 * It never replaces, installs or starts an app. "--verify [path]" only reads.
 */
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { drawMark } from "../src/icon.ts";
import { icnsProblems, makeIcns } from "./icns.ts";

export const BUNDLE_ID = "dev.zorro.desktop";
export const MICROPHONE_REASON = "Zorro uses the microphone when you start dictation or a voice call.";
const NAME = "Zorro";
const ICON = "Zorro.icns";
const OUTPUT = ["dist", "mac"] as const;
const LICENSES = {
  "LICENSE.zorro.txt": ["project", "..", "LICENSE"],
  "NOTICE.md": ["project", "NOTICE.md"],
  "LICENSE.electron.txt": ["electron", "LICENSE"],
  "LICENSES.chromium.html": ["electron", "LICENSES.chromium.html"],
} as const;

const CODESIGN = "/usr/bin/codesign";
const DITTO = "/usr/bin/ditto";
const PLUTIL = "/usr/bin/plutil";

export type Info = Record<string, unknown>;
export type Run = (command: string, args: readonly string[], input?: string) => { stdout: string; stderr: string };

/** Tools get no variables that could hold a secret or change what they do. */
const runTool: Run = (command, args, input) => {
  const { HOME, TMPDIR } = process.env;
  const env = { PATH: "/usr/bin:/bin", LANG: "C", HOME, TMPDIR };
  const { error, status, stdout, stderr } = spawnSync(command, args, { input, env, encoding: "utf8" });
  if (error) throw error;
  if (status !== 0) throw new Error(`${basename(command)} failed: ${(stderr || stdout).trim()}`);
  return { stdout, stderr };
};

// ---- Rules ----

/** Electron's own Info.plist, turned into Zorro's. The microphone is the only device the app may ask for. */
export function appInfo(electron: Info, version: string): Info {
  const dropped = new Set(["CFBundleIconName", "ElectronAsarIntegrity"]);
  const kept = Object.entries(electron).filter(([key]) => !dropped.has(key) && !key.endsWith("UsageDescription"));
  return {
    ...Object.fromEntries(kept),
    CFBundleDisplayName: NAME,
    CFBundleExecutable: NAME,
    CFBundleIconFile: ICON,
    CFBundleIdentifier: BUNDLE_ID,
    CFBundleName: NAME,
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    NSMicrophoneUsageDescription: MICROPHONE_REASON,
  };
}

/** "Electron Helper (GPU).app" becomes dev.zorro.desktop.helper.GPU. Electron finds helpers by file name, so those stay. */
export function helperId(file: string): string {
  const variant = /\((\w+)\)\.app$/.exec(file)?.[1];
  return `${BUNDLE_ID}.helper${variant ? `.${variant}` : ""}`;
}

export function infoProblems(info: Info, version: unknown): string[] {
  const expected = appInfo({}, String(version));
  const wrong = Object.keys(expected).filter((key) => info[key] !== expected[key]);
  const extra = Object.keys(info).filter((key) => key.endsWith("UsageDescription") && !(key in expected));
  return [...wrong.map((key) => `Info.plist has the wrong ${key}`), ...extra.map((key) => `Info.plist has ${key}`)];
}

/** Only compiled code and a short package.json belong here, so no settings, secrets or packages can slip in. */
export function payloadProblems(folder: string): string[] {
  const files = new Set<string>();
  const problems: string[] = [];
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const path = relative(folder, join(entry.parentPath, entry.name));
    if (entry.isFile() && /^(package\.json|dist\/[\w-]+\.js)$/.test(path)) files.add(path);
    else if (!entry.isDirectory() || path !== "dist") problems.push(`unexpected in the app: ${path}`);
  }
  for (const path of ["package.json", "dist/main.js"]) if (!files.has(path)) problems.push(`missing in the app: ${path}`);
  if (files.has("package.json")) {
    const manifest = readJson(join(folder, "package.json"));
    if (JSON.stringify(manifest) !== JSON.stringify(appManifest(manifest))) problems.push("package.json has extra fields");
  }
  return problems;
}

export function appManifest({ name, productName, version, type, main }: Info): Info {
  return { name, productName, version, type, main };
}

/** Reads what "codesign --display --verbose=2" prints. */
export function signatureProblems(details: string): string[] {
  const lines = new Set(details.split("\n"));
  return [`Identifier=${BUNDLE_ID}`, "Signature=adhoc"]
    .filter((line) => !lines.has(line))
    .map((line) => `the signature does not say ${line}`);
}

// ---- Files ----

function readJson(path: string): Info {
  return JSON.parse(readFileSync(path, "utf8")) as Info;
}

function readInfo(run: Run, path: string): Info {
  return JSON.parse(run(PLUTIL, ["-convert", "json", "-o", "-", path]).stdout) as Info;
}

function writeInfo(run: Run, path: string, info: Info): void {
  run(PLUTIL, ["-convert", "xml1", "-o", path, "-"], JSON.stringify(info));
}

function electronFolder(root: string, version: unknown): string {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("package.json must name one exact version of Electron.");
  const folder = join(root, "node_modules", "electron");
  let installed: string;
  try {
    lstatSync(join(folder, "dist", "Electron.app"));
    installed = readFileSync(join(folder, "dist", "version"), "utf8").trim().replace(/^v/, "");
  } catch {
    throw new Error("Electron is not downloaded yet. Run: npm ci && node node_modules/electron/install.js");
  }
  if (installed !== version) throw new Error(`Electron ${version} is needed, but ${installed} is installed. Run: npm ci`);
  return join(folder, "dist");
}

/** Makes the output folder. A link on the way could lead the app, or the cleanup, somewhere else. */
function outputFolder(root: string): string {
  let folder = root;
  for (const name of OUTPUT) {
    folder = join(folder, name);
    mkdirSync(folder, { recursive: true });
    if (!lstatSync(folder).isDirectory()) throw new Error(`${folder} must be a folder, not a link.`);
  }
  return folder;
}

/** Check the directory and each notice without following links. */
function licenseProblems(resources: string): string[] {
  const folder = join(resources, "licenses");
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())
    return ["expected a licenses directory inside the app"];
  const problems: string[] = [];
  for (const name of Object.keys(LICENSES)) {
    const entry = lstatSync(join(folder, name), { throwIfNoEntry: false });
    if (!entry) problems.push(`missing license file: ${name}`);
    else if (!entry.isFile()) problems.push(`license file is not a plain file: ${name}`);
    else if (!entry.size) problems.push(`empty license file: ${name}`);
  }
  return problems;
}

/** Reads the app and changes nothing. */
export function verifyApp(app: string, run: Run = runTool): void {
  const contents = join(app, "Contents");
  const resources = join(contents, "Resources");
  run(CODESIGN, ["--verify", "--deep", "--strict", app]);
  const problems = [
    ...signatureProblems(run(CODESIGN, ["--display", "--verbose=2", app]).stderr),
    ...payloadProblems(join(resources, "app")),
    ...licenseProblems(resources),
    ...icnsProblems(readFileSync(join(resources, ICON))),
    ...infoProblems(readInfo(run, join(contents, "Info.plist")), readJson(join(resources, "app", "package.json")).version),
  ];
  if (problems.length > 0) throw new Error(`${app} is not as it should be:\n- ${problems.join("\n- ")}`);
}

export function packageMac(folder: string, icon: () => Buffer, run: Run = runTool): string {
  const root = realpathSync(folder);
  const manifest = readJson(join(root, "package.json"));
  const electron = electronFolder(root, (manifest.devDependencies as Info | undefined)?.electron);
  const output = outputFolder(root);
  const target = join(output, `${NAME}.app`);
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`${target} already exists. Move it away first.`);

  const staging = mkdtempSync(join(output, ".staging-"));
  try {
    const app = join(staging, `${NAME}.app`);
    const contents = join(app, "Contents");
    const resources = join(contents, "Resources");
    // Without extended attributes, which codesign refuses.
    run(DITTO, ["--norsrc", "--noextattr", "--noqtn", "--noacl", join(electron, "Electron.app"), app]);

    renameSync(join(contents, "MacOS", "Electron"), join(contents, "MacOS", NAME));
    for (const name of ["default_app.asar", "electron.icns"]) rmSync(join(resources, name), { force: true });
    writeFileSync(join(resources, ICON), icon());

    // Compiled afresh, because the usual dist folder can hold files whose source is gone.
    const payload = join(resources, "app");
    mkdirSync(payload);
    const compiler = join(root, "node_modules", "typescript", "bin", "tsc");
    run(process.execPath, [compiler, "-p", join(root, "tsconfig.build.json"), "--outDir", join(payload, "dist")]);
    writeFileSync(join(payload, "package.json"), `${JSON.stringify(appManifest(manifest), null, 2)}\n`);

    const licenses = join(resources, "licenses");
    mkdirSync(licenses);
    for (const [name, [source, ...path]] of Object.entries(LICENSES))
      writeFileSync(join(licenses, name), readFileSync(join(source === "project" ? root : electron, ...path)));

    const info = join(contents, "Info.plist");
    writeInfo(run, info, appInfo(readInfo(run, info), String(manifest.version)));
    const frameworks = join(contents, "Frameworks");
    for (const file of readdirSync(frameworks).filter((name) => name.endsWith(".app"))) {
      const path = join(frameworks, file, "Contents", "Info.plist");
      writeInfo(run, path, { ...readInfo(run, path), CFBundleIdentifier: helperId(file) });
    }

    // "-" signs without an identity. Nothing is looked up in a keychain, and no time stamp is fetched.
    run(CODESIGN, ["--force", "--deep", "--sign", "-", "--timestamp=none", app]);
    verifyApp(app, run);
    // Should another run have finished meanwhile, this fails, because a folder with content is not replaced.
    renameSync(app, target);
    return target;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function main(args: readonly string[]): void {
  if (process.platform !== "darwin") throw new Error("This works only on macOS.");
  const root = dirname(import.meta.dirname);
  const [option, path, ...rest] = args;
  if (option === undefined) {
    const app = packageMac(root, () => makeIcns((size) => drawMark(size, "tile")));
    console.log(`Made and verified ${app}`);
  } else if (option === "--verify" && rest.length === 0) {
    const app = resolve(path ?? join(root, ...OUTPUT, `${NAME}.app`));
    verifyApp(app);
    console.log(`Verified ${app}`);
  } else throw new Error("Usage: node scripts/package-mac.ts [--verify [path to Zorro.app]]");
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
