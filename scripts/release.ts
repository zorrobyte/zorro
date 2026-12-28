/**
 * Packs what the backend and the app need to run into one archive, and checks an unpacked copy of it.
 *
 * The same source gives the same bytes on every machine: names are sorted, and times, owners and permissions are fixed.
 * The tar is not compressed, because the output of gzip can differ between Node versions. `release.json` lists every
 * file with its SHA-256, and the name of the release holds the start of that list's own hash.
 */
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  assertCopied,
  contains,
  type Entry,
  placeOf,
  RecoveryError,
  runAsProgram,
  statOf,
  syncFolder,
  transfer,
} from "./backup.ts";

export interface Release {
  format: "zorro-release";
  version: 1;
  /** From package.json. */
  release: string;
  files: Extract<Entry, { kind: "file" }>[];
}

/** Where to look. Everything else in the project stays out. */
const SOURCES = [
  "LICENSE",
  "README.md",
  "app",
  "deploy",
  "package-lock.json",
  "package.json",
  "plugins",
  "scripts",
  "src",
];
/** What may be in a release. Any other file below SOURCES stops the build, so nothing is missed or let in silently. */
const RUNTIME = [
  /^(LICENSE|README\.md|package(-lock)?\.json)$/,
  /^(app|src)\/[\w-]+\.ts$/,
  // The guide to the app. No other Markdown belongs in this folder.
  /^app\/README\.md$/,
  /^app\/public\/[\w-]+\.(css|html|js|svg|webmanifest)$/,
  /^plugins\/[\w-]+\/[\w-]+\.(css|html|js|md|ts)$/,
  // The helpers for the optional embeddings and for speech on a Mac. No other Python file belongs here.
  /^plugins\/(memory\/encode|speech\/transcribe)\.py$/,
  /^scripts\/(backup|check-chats|check-memory|doctor|docker-init|release|reset|restore)\.ts$/,
  // The example proxies, for the app and for public pages. A Caddyfile in use can hold the owner's address and keys.
  /^deploy\/([\w-]+\.(md|service)|Caddyfile(\.pages)?\.example|Dockerfile(\.dockerignore)?|compose(\.computer)?\.yaml)$/,
];
/** Keys that someone pasted into a file that is packed. Only those with a form that is easy to tell are found. */
const KEYS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[\w+/]/,
  /\b(sk-|ak_|gh[opsu]_|github_pat_|xox[abp]-|hf_|npm_)[\w-]{20,}/,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/,
  /^\s*(export )?[A-Z][A-Z0-9_]*_(KEY|SECRET|TOKEN)=["']?[\w+/-]{32,}/m,
];
const MANIFEST = "release.json";
/** Put there by macOS. */
const CLUTTER = ".DS_Store";
const MODE = 0o644;
/** 1980-01-01, since some versions of tar warn about 1970. */
const TIME = 315_532_800;
const BLOCK = 512;

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const nameOf = (release: string, manifest: Buffer) => `zorro-${release}-${sha256(manifest).slice(0, 12)}`;
const lines = (paths: string[]) => paths.map((path) => `\n  ${JSON.stringify(path)}`).join("");
/** Never through a link. */
const read = (path: string) => readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });

/** Everything at or below a path that is not a folder. Links are reported and never followed. */
async function list(root: string, path: string): Promise<{ path: string; stats: Stats }[]> {
  const stats = await statOf(join(root, path));
  if (!stats) throw new RecoveryError(`${join(root, path)} is missing.`);
  if (!stats.isDirectory()) return [{ path, stats }];
  const found: { path: string; stats: Stats }[] = [];
  for (const name of await readdir(join(root, path)))
    if (name !== CLUTTER) found.push(...(await list(root, `${path}/${name}`)));
  return found;
}

/** One regular file as a POSIX tar stores it. Unpacking makes the folders. */
function tarred(path: string, data: Buffer): Buffer[] {
  if (Buffer.byteLength(path) > 100) throw new RecoveryError(`${path} is too long a name for the archive.`);
  const header = Buffer.alloc(BLOCK);
  const octal = (value: number, offset: number, digits: number) =>
    header.write(value.toString(8).padStart(digits, "0"), offset);
  header.write(path, 0);
  octal(MODE, 100, 7);
  // The owner and the group, without names. An ordinary user who unpacks the archive owns the files.
  octal(0, 108, 7);
  octal(0, 116, 7);
  octal(data.length, 124, 11);
  octal(TIME, 136, 11);
  header.write("0", 156);
  header.write("ustar\x0000", 257);
  // The checksum counts its own field as spaces.
  header.fill(" ", 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  octal(checksum, 148, 6);
  header[154] = 0;
  return [header, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)];
}

/** Writes the archive and its checksum to a new folder. */
export async function buildRelease(options: { output: string; source?: string }) {
  const source = await realpath(options.source ?? join(import.meta.dirname, ".."));
  const output = await placeOf(options.output);
  if (await statOf(output)) throw new RecoveryError(`${output} already exists. Choose a new name.`);
  if (contains(source, output)) throw new RecoveryError("Put the release outside the project.");

  const found = (await Promise.all(SOURCES.map((path) => list(source, path)))).flat();
  const refused = found.filter(
    ({ path, stats }) => !stats.isFile() || !RUNTIME.some((allowed) => allowed.test(path)),
  );
  if (refused.length)
    throw new RecoveryError(
      `These do not belong in a release. Remove them, or add their kind to RUNTIME in scripts/release.ts:${lines(refused.map(({ path }) => path).sort())}`,
    );

  const paths = found.map(({ path }) => path).sort();
  const contents = new Map<string, Buffer>();
  for (const path of paths) contents.set(path, await read(join(source, path)));
  const exposed = paths.filter((path) => {
    const text = contents.get(path)!.toString("utf8");
    return KEYS.some((key) => key.test(text));
  });
  // Without the key itself, because this ends up in terminals and logs.
  if (exposed.length)
    throw new RecoveryError(`These seem to hold a key. Take it out, and replace it:${lines(exposed)}`);
  const { version } = JSON.parse(contents.get("package.json")!.toString("utf8")) as { version?: unknown };
  if (typeof version !== "string" || !/^\d[\w.-]{0,31}$/.test(version))
    throw new RecoveryError("package.json has no usable version.");

  const release: Release = {
    format: "zorro-release",
    version: 1,
    release: version,
    files: Array.from(contents, ([path, data]) => ({
      path,
      kind: "file",
      mode: MODE,
      size: data.length,
      sha256: sha256(data),
    })),
  };
  const manifest = Buffer.from(`${JSON.stringify(release, null, 1)}\n`);
  const name = nameOf(version, manifest);
  contents.set(MANIFEST, manifest);
  const archive = Buffer.concat([
    ...[...contents].flatMap(([path, data]) => tarred(`${name}/${path}`, data)),
    Buffer.alloc(2 * BLOCK),
  ]);
  const digest = sha256(archive);

  const stage = await mkdtemp(`${output}.partial-`);
  const fresh = { flag: "wx", flush: true };
  try {
    await writeFile(join(stage, `${name}.tar`), archive, fresh);
    // The format that `sha256sum -c` reads.
    await writeFile(join(stage, `${name}.tar.sha256`), `${digest}  ${name}.tar\n`, fresh);
    await syncFolder(stage);
    await rename(stage, output);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  await syncFolder(dirname(output));
  return { name, digest, archive: join(output, `${name}.tar`), release };
}

/** Checks an unpacked release without changing it. What npm installed is not part of it. */
export async function verifyRelease(folder: string) {
  const root = await realpath(folder).catch(() => {
    throw new RecoveryError(`${folder} does not exist.`);
  });
  if (!(await statOf(join(root, MANIFEST)))?.isFile())
    throw new RecoveryError(`${root} is not an unpacked release: it has no ${MANIFEST}.`);
  const manifest = await read(join(root, MANIFEST));
  let release: Partial<Release> | null;
  try {
    release = JSON.parse(manifest.toString("utf8"));
  } catch {
    throw new RecoveryError(`${MANIFEST} is not JSON.`);
  }
  if (
    release?.format !== "zorro-release" ||
    release.version !== 1 ||
    typeof release.release !== "string" ||
    !Array.isArray(release.files) ||
    !release.files.every((file) => typeof file?.path === "string")
  )
    throw new RecoveryError(`${MANIFEST} has an unknown format or version.`);

  // Only files that are found here are opened, so a path in the list cannot lead anywhere else.
  const expected = new Map(release.files.map((file) => [file.path, file]));
  const names = (await readdir(root)).filter((name) => ![MANIFEST, CLUTTER, "node_modules"].includes(name));
  const found = (await Promise.all(names.map((name) => list(root, name)))).flat();
  const extra = found.filter(({ path, stats }) => !stats.isFile() || !expected.has(path));
  if (extra.length)
    throw new RecoveryError(`Not part of the release:${lines(extra.map(({ path }) => path).sort())}`);
  const present = new Set(found.map(({ path }) => path));
  const missing = [...expected.keys()].filter((path) => !present.has(path));
  if (missing.length) throw new RecoveryError(`Missing from the release:${lines(missing)}`);
  for (const [path, file] of expected) assertCopied(file, await transfer(join(root, path)));
  return { name: nameOf(release.release, manifest), files: expected.size };
}

const USAGE = `Usage:
  node scripts/release.ts --output FOLDER
  node scripts/release.ts --verify FOLDER`;

await runAsProgram(import.meta.url, async () => {
  const { values } = parseArgs({ options: { output: { type: "string" }, verify: { type: "string" } } });
  if (values.verify && !values.output) {
    const { name, files } = await verifyRelease(values.verify);
    console.log(`${name} is intact: ${files} files.`);
  } else if (values.output && !values.verify) {
    const { archive, digest, release } = await buildRelease({ output: values.output });
    console.log(`Packed ${release.files.length} files in ${archive}`);
    console.log(`SHA-256: ${digest}`);
    console.log("Keep the SHA-256 somewhere else, to check the archive on the other host.");
  } else throw new RecoveryError(USAGE);
});
