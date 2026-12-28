import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { createBackup, type Manifest, PLATFORM, RecoveryError, verifyBackup } from "../scripts/backup.ts";
import { restoreBackup } from "../scripts/restore.ts";

/** In every file that must stay behind, and nowhere else. */
const PRIVATE = "stays-on-this-host";
/** In what moves although it is sensitive. It is copied as it is, and never shown. */
const SENSITIVE = "moves-and-is-secret";
const PORTABLE = { portable: true };
const CONFIG = `# ${SENSITIVE}
owner: Test
providers:
  local: { baseUrl: "http://127.0.0.1:8000/v1", key: MODEL_KEY, models: [{ id: a, context: 1000 }] }
  remote: { baseUrl: "https://models.example/v1", key: OTHER_KEY, models: [{ id: b, context: 1000 }] }
plugins:
  memory: {}
  computer: { enabled: true, executable: /Applications/Chromium.app/Contents/MacOS/Chromium }
  clips: { enabled: true, ffmpeg: /opt/homebrew/bin/ffmpeg }
  speech: { engine: mac, enabled: true, python: /Users/me/speech/bin/python, model: /Users/me/models/whisper }
`;
/** The working folder of a clip is named by its id and what mkdtemp adds. */
const CLIP = "3f2b8c1e-9a4d-4e6f-8b7a-0c1d2e3f4a5b";
const CLIP_RUN = `clips/${CLIP}-aB3dE6`;

/** Memory as Zorro keeps it now: dated notes, and two short files that are always at hand. */
const MEMORY = {
  "MEMORY.md": "- Works from Utrecht\n",
  "USER.md": "- Prefers short answers\n",
  "memory/2026-12-27.md": "- Said that the boat is sold\n",
  "memory/2026-12-28.md": "- Will call the bank\n",
};
const STAYS = [
  "action-relay.sqlite",
  "app.env",
  // Databases that an earlier version left behind. Only PG_VERSION tells what they are.
  "archive/data/PG_VERSION",
  "archive/data/global/1262",
  "backend.log",
  "backend.log.1",
  `${CLIP_RUN}/card-00.png`,
  `${CLIP_RUN}/clip.mp4`,
  "computer/home/.config/state",
  "computer/profile/Default/Cookies",
  "computer/session.json",
  "computer/something-new",
  "computer/tmp/part",
  "media/tmp-0a1b/data",
  "old-facts/PG_VERSION",
  "old-facts/base/1/1259",
  "old-facts/base/1/PG_VERSION",
  "old-facts/postmaster.pid",
  "old-facts.err.log",
  "preferences.json.0b7e.tmp",
  "render/in/a.png",
  "secrets.env",
  "secrets.env.bak",
  "specialists-import-aB3dE6/copy.sqlite",
  "workspace/.zorro/tmp/half",
];
const OMITTED = [
  "action-relay.sqlite",
  "app.env",
  "archive/data",
  "backend.log",
  "backend.log.1",
  CLIP_RUN,
  "computer/home",
  "computer/profile",
  "computer/session.json",
  "computer/something-new",
  "computer/tmp",
  "media/tmp-0a1b",
  "old-facts",
  "old-facts.err.log",
  "preferences.json.0b7e.tmp",
  "render",
  "secrets.env",
  "secrets.env.bak",
  "specialists-import-aB3dE6",
  "workspace/.zorro/tmp",
];
const MOVES = {
  ...MEMORY,
  // Next to an old database, but not part of it.
  "archive/notes.md": "written by the owner",
  // The owner's own project is not something that an earlier version left behind.
  "workspace/project/PG_VERSION": "18\n",
  "config.yaml": CONFIG,
  "persona.md": "Be brief.\n",
  "preferences.json": '{ "name": "Test" }\n',
  "computer/downloads/report": "a download",
  "computer/shots/1-a.jpg": "a picture",
  // Not sent yet: still pending work of the owner.
  "media/0c1d/data": "an upload",
  "library/document": "a document",
  // Zorro never makes or sweeps these names, so somebody else put them there.
  "clips/holiday.mp4": "a video of the owner",
  [`clips/${CLIP}/notes.txt`]: "a folder without the last part of the name",
  [`${CLIP_RUN}-copy/clip.mp4`]: "a copy that the owner made",
  [`workspace/${CLIP_RUN}/clip.mp4`]: "a folder of the owner",
  "spaces/space": "a space",
  "workspace/notes.log": "a file of the owner, not a log of Zorro",
  "workspace/render/in.txt": "a folder of the owner",
  // Only the env files directly in the home are Zorro's own.
  "workspace/.env": `KEY=${SENSITIVE}\n`,
  "workspace/secrets.env": `KEY=${SENSITIVE}\n`,
  "workspace/project/.env.local": `KEY=${SENSITIVE}\n`,
  "workspace/project/app.env": `KEY=${SENSITIVE}\n`,
  "workspace/.zorro/trash/.env": `KEY=${SENSITIVE}\n`,
  "workspace/.zorro/trash/old": "in the trash",
  "workspace/.zorro/versions/older": "an earlier version",
};

const refusal = (pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof RecoveryError, String(error));
  assert.match(error.message, pattern);
  return true;
};

function put(home: string, path: string, content: string) {
  mkdirSync(dirname(join(home, path)), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, path), content, { mode: 0o600 });
}

function column(home: string, table: string, name: string) {
  const database = new DatabaseSync(join(home, "zorro.sqlite"));
  try {
    return database
      .prepare(`SELECT ${name} FROM ${table}`)
      .all()
      .map((row) => row[name]);
  } finally {
    database.close();
  }
}

/** Stands for the work that Zorro's database still has to do. */
const pending = (home: string) => column(home, "pending", "task");
/** Stands for when that work is due. */
const deadlines = (home: string) => column(home, "deadlines", "due");
const DUE = "2027-01-05T09:00:00.000Z";
/** Stands for any sensitive data in the same database, also what no plugin reads any more. */
const sensitiveRows = (home: string) => column(home, "sensitive", "secret");

/** SQLite's own copy of a database has the same rows but not the same bytes. The lease file only comes and goes. */
const VARIES = /^([^/]+\.sqlite(-\w+)?|zorro\.lock)$/;

/** Every other item below a folder with its content. Links are not followed. */
function contents(root: string) {
  const items = readdirSync(root, { recursive: true, withFileTypes: true }).map((item): [string, string] => {
    const path = join(item.parentPath, item.name);
    const content = item.isFile()
      ? readFileSync(path, "utf8")
      : item.isSymbolicLink()
        ? `-> ${readlinkSync(path)}`
        : "a folder";
    return [path.slice(root.length + 1), content];
  });
  return Object.fromEntries(items.filter(([path]) => !VARIES.test(path)));
}

/** Zorro's database, with work that is not finished. */
function operational(home: string) {
  const database = new DatabaseSync(join(home, "zorro.sqlite"));
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE pending (task TEXT)");
  database.exec("INSERT INTO pending VALUES ('approve'), ('remind')");
  database.exec(`CREATE TABLE deadlines (due TEXT); INSERT INTO deadlines VALUES ('${DUE}')`);
  database.exec(`CREATE TABLE sensitive (secret TEXT); INSERT INTO sensitive VALUES ('${SENSITIVE}')`);
  database.close();
}

/** A home that has been through earlier versions, with everything a home can have. */
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zorro-portable-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const output = join(root, "backup");
  const target = join(root, "restored");
  for (const path of STAYS) if (!path.startsWith("action-relay")) put(home, path, PRIVATE);
  for (const [path, content] of Object.entries(MOVES)) put(home, path, content);
  const relay = new DatabaseSync(join(home, "action-relay.sqlite"));
  relay.exec(`CREATE TABLE receipts (id TEXT); INSERT INTO receipts VALUES ('${PRIVATE}')`);
  relay.close();
  operational(home);
  return { root, home, output, target };
}

/** Changes the manifest and makes its checksum fit, as a backup from elsewhere could have it. */
function forge(output: string, change: (manifest: Manifest) => void) {
  const file = join(output, "manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  change(manifest);
  const text = JSON.stringify(manifest);
  writeFileSync(file, text);
  const digest = createHash("sha256").update(text).digest("hex");
  writeFileSync(join(output, "manifest.sha256"), `${digest}  manifest.json\n`);
}

test("memory and pending work of a fresh home are in both kinds of backup", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zorro-portable-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const files = { ...MEMORY, "config.yaml": "owner: Test\nplugins:\n  memory: {}\n" };
  for (const [path, content] of Object.entries(files)) put(home, path, content);
  operational(home);
  for (const options of [{}, PORTABLE]) {
    const name = "portable" in options ? "portable" : "complete";
    const output = join(root, name);
    const target = join(root, `${name}-restored`);
    const { manifest } = await createBackup({ home, output, ...options });
    assert.deepEqual(manifest.omitted, "portable" in options ? [] : undefined);
    assert.deepEqual(manifest.skipped, []);
    await restoreBackup({ from: output, home: target, ...options });
    assert.deepEqual(contents(target), { ...files, memory: "a folder" });
    assert.deepEqual(pending(target), ["approve", "remind"]);
    assert.deepEqual(deadlines(target), [DUE]);
  }
});

test("a portable backup has chats, memory, files, settings and pending work, but nothing bound to the host", async (t) => {
  const { home, output } = fixture(t);
  const before = contents(home);
  const { digest, manifest } = await createBackup({ home, output, ...PORTABLE });
  assert.equal(manifest.portable, true);
  assert.deepEqual(manifest.omitted, [...OMITTED].sort());
  assert.deepEqual(manifest.skipped, []);
  assert.equal((await verifyBackup(output, digest)).digest, digest);

  const data = join(output, "data");
  const files = manifest.entries.filter(({ kind }) => kind === "file").map(({ path }) => path);
  assert.deepEqual(files.sort(), [...Object.keys(MOVES), "zorro.sqlite"].sort());
  for (const [path, content] of Object.entries(MOVES))
    assert.equal(readFileSync(join(data, path), "utf8"), content);
  assert.deepEqual(pending(data), ["approve", "remind"]);
  assert.deepEqual(sensitiveRows(data), [SENSITIVE]);
  for (const item of readdirSync(output, { recursive: true, withFileTypes: true }))
    if (item.isFile()) {
      const bytes = readFileSync(join(item.parentPath, item.name));
      assert.ok(!bytes.includes(PRIVATE), `${item.name} has what must stay behind`);
    }

  // The home is only read.
  assert.deepEqual(contents(home), before);
});

test("without the option a backup stays complete", async (t) => {
  const { home, output, target } = fixture(t);
  const { manifest } = await createBackup({ home, output });
  assert.ok(!("portable" in manifest) && !("omitted" in manifest));
  const paths = new Set(manifest.entries.map(({ path }) => path));
  for (const path of [...STAYS, ...Object.keys(MOVES)]) assert.ok(paths.has(path), path);
  await assert.rejects(
    restoreBackup({ from: output, home: target, portable: true }),
    refusal(/is a complete backup/),
  );
  assert.ok(!existsSync(target));
  const { check } = await restoreBackup({ from: output, home: target });
  assert.deepEqual(check, []);
  assert.deepEqual(contents(target), contents(home));
  assert.deepEqual(pending(target), ["approve", "remind"]);
  assert.deepEqual(deadlines(target), [DUE]);
});

test("a portable backup restores on another kind of system, and names the settings to check", async (t) => {
  const { root, home, output, target } = fixture(t);
  await createBackup({ home, output, ...PORTABLE });
  forge(output, (manifest) => {
    assert.equal(manifest.platform, PLATFORM);
    manifest.platform = "elsewhere-arm64";
  });
  await assert.rejects(restoreBackup({ from: output, home: target }), refusal(/not complete.*--portable/));
  assert.ok(!existsSync(target));

  const source = contents(home);
  const { previous, check } = await restoreBackup({ from: output, home: target, portable: true });
  assert.equal(previous, undefined);
  assert.deepEqual(check, [
    "providers.local.baseUrl",
    "plugins.computer.executable",
    "plugins.clips.ffmpeg",
    "plugins.speech.python",
    "plugins.speech.model",
  ]);
  assert.deepEqual(pending(target), ["approve", "remind"]);
  assert.deepEqual(deadlines(target), [DUE]);
  assert.deepEqual(sensitiveRows(target), [SENSITIVE]);
  for (const [path, content] of Object.entries(MOVES))
    assert.equal(readFileSync(join(target, path), "utf8"), content);
  for (const path of OMITTED) assert.ok(!existsSync(join(target, path)), path);

  // Nothing appeared anywhere else, and the source is as it was.
  assert.deepEqual(readdirSync(root).sort(), ["backup", "home", "restored"]);
  assert.deepEqual(contents(home), source);
});

test("an older portable backup that has the working files of a clip still restores", async (t) => {
  const { home, output, target } = fixture(t);
  await createBackup({ home, output, ...PORTABLE });
  const path = `${CLIP_RUN}/card-00.png`;
  const content = "half a clip";
  put(join(output, "data"), path, content);
  forge(output, ({ entries }) => {
    const sha256 = createHash("sha256").update(content).digest("hex");
    entries.push(
      { path: CLIP_RUN, kind: "folder" },
      { path, kind: "file", mode: 0o600, size: content.length, sha256 },
    );
  });
  await restoreBackup({ from: output, home: target, portable: true });
  assert.equal(readFileSync(join(target, path), "utf8"), content);
  assert.equal(readFileSync(join(target, "clips/holiday.mp4"), "utf8"), MOVES["clips/holiday.mp4"]);
});

test("a config.yaml that cannot be read does not stop the restore", async (t) => {
  const { home, output, target } = fixture(t);
  writeFileSync(join(home, "config.yaml"), "owner: [");
  await createBackup({ home, output, ...PORTABLE });
  const { check } = await restoreBackup({ from: output, home: target, portable: true });
  assert.deepEqual(check, []);
  assert.equal(readFileSync(join(target, "config.yaml"), "utf8"), "owner: [");
});

test("an occupied home is replaced only on request, and is kept with its memory and keys", async (t) => {
  const { root, home, output, target } = fixture(t);
  await createBackup({ home, output, ...PORTABLE });
  mkdirSync(target);
  const other = new DatabaseSync(join(target, "zorro.sqlite"));
  other.exec("CREATE TABLE pending (task TEXT); INSERT INTO pending VALUES ('other')");
  other.close();
  put(target, "secrets.env", "KEY=other\n");
  put(target, "MEMORY.md", "- Other facts\n");
  put(target, "memory/2026-01-01.md", "- Another day\n");
  const before = contents(target);

  await assert.rejects(
    restoreBackup({ from: output, home: target, portable: true }),
    refusal(/not empty.*--replace/),
  );
  await assert.rejects(
    restoreBackup({ from: output, home: target, replace: true }),
    refusal(/portable backup/),
  );
  assert.deepEqual(contents(target), before);
  assert.deepEqual(readdirSync(root).sort(), ["backup", "home", "restored"]);

  const { previous } = await restoreBackup({ from: output, home: target, portable: true, replace: true });
  assert.ok(previous);
  assert.deepEqual(contents(previous), before);
  assert.deepEqual(pending(previous), ["other"]);
  // The two homes are never mixed.
  assert.ok(!existsSync(join(target, "memory/2026-01-01.md")) && !existsSync(join(target, "secrets.env")));
  assert.equal(readFileSync(join(target, "MEMORY.md"), "utf8"), MEMORY["MEMORY.md"]);
  assert.deepEqual(pending(target), ["approve", "remind"]);
});

test("links are ignored only inside what stays behind", async (t) => {
  const { root, home, output } = fixture(t);
  const program = join(root, "program");
  writeFileSync(program, PRIVATE);
  // A database and Chromium can both link to what is installed on this computer.
  symlinkSync(program, join(home, "old-facts", "program"));
  symlinkSync(program, join(home, "computer", "profile", "RunningChromeVersion"));
  // Even a mark that is a link itself keeps the whole folder out.
  rmSync(join(home, "archive/data/PG_VERSION"));
  symlinkSync(program, join(home, "archive/data/PG_VERSION"));
  await assert.rejects(createBackup({ home, output }), refusal(/old-facts\/program/));
  const { manifest } = await createBackup({ home, output, ...PORTABLE });
  assert.deepEqual(manifest.skipped, []);
  assert.deepEqual(manifest.omitted, [...OMITTED].sort());

  symlinkSync(program, join(home, "workspace", "tool"));
  const second = join(root, "second");
  await assert.rejects(
    createBackup({ home, output: second, ...PORTABLE }),
    refusal(/--skip-links:\n {2}"workspace\/tool"$/),
  );
  assert.ok(!existsSync(second));
  const skipped = await createBackup({ home, output: second, skipLinks: true, ...PORTABLE });
  assert.deepEqual(skipped.manifest.skipped, ["workspace/tool"]);
  assert.equal(readFileSync(program, "utf8"), PRIVATE);
});

for (const folder of ["computer/downloads", "memory"])
  test(`${folder} is not followed when it is a link to a folder elsewhere`, async (t) => {
    const { root, home, output } = fixture(t);
    const elsewhere = join(root, "elsewhere");
    put(elsewhere, "letter", PRIVATE);
    rmSync(join(home, folder), { recursive: true });
    symlinkSync(elsewhere, join(home, folder));
    await assert.rejects(createBackup({ home, output, ...PORTABLE }), refusal(new RegExp(`"${folder}"`)));
    const { manifest } = await createBackup({ home, output, skipLinks: true, ...PORTABLE });
    assert.deepEqual(manifest.skipped, [folder]);
    assert.ok(!manifest.entries.some(({ path }) => path.includes("letter")));
  });

test("a manifest cannot call a backup portable and still bring what must stay behind", async (t) => {
  const { home, output, target } = fixture(t);
  await createBackup({ home, output, ...PORTABLE });
  const original = readFileSync(join(output, "manifest.json"), "utf8");
  const file = { kind: "file", mode: 0o600, size: 0, sha256: createHash("sha256").digest("hex") } as const;
  const changes: [RegExp, (manifest: Manifest) => void][] = [
    [/must not have "secrets\.env"/, ({ entries }) => entries.push({ path: "secrets.env", ...file })],
    [
      /must not have "facts\/PG_VERSION"/,
      ({ entries }) => entries.push({ path: "facts", kind: "folder" }, { path: "facts/PG_VERSION", ...file }),
    ],
    [
      /must not have "computer\/profile"/,
      ({ entries }) => entries.push({ path: "computer/profile", kind: "folder" }),
    ],
    [/unsafe path/, ({ entries }) => entries.push({ path: "../escape", ...file })],
    [
      /whether it is portable/,
      (manifest) => {
        Object.assign(manifest, { portable: false });
      },
    ],
    [
      /whether it is portable/,
      (manifest) => {
        delete manifest.omitted;
      },
    ],
  ];
  for (const [message, change] of changes) {
    writeFileSync(join(output, "manifest.json"), original);
    forge(output, change);
    await assert.rejects(restoreBackup({ from: output, home: target, portable: true }), refusal(message));
  }
  assert.ok(!existsSync(target));
});

test("the commands make, verify and restore a portable backup without showing anything private", (t) => {
  const { home, output, target } = fixture(t);
  const run = (script: string, ...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, "../scripts", script), ...args], {
      encoding: "utf8",
      env: { ...process.env, ZORRO_HOME: home },
    });
  const made = run("backup.ts", "--portable", "--output", output);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /^Left out: "old-facts"$/m);
  assert.match(made.stdout, /not encrypted and still contains secrets.*Protect it like a complete backup/);
  assert.match(made.stdout, /not a complete backup.*deploy\/recovery\.md/);
  // There is no such feature, so there are no such keys.
  assert.doesNotMatch(made.stdout, /network keys/i);
  const digest = /^Digest: ([0-9a-f]{64})$/m.exec(made.stdout)?.[1];
  assert.ok(digest);
  const verified = run("backup.ts", "--verify", output, "--digest", digest);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /^The portable backup of /);

  const refused = run("restore.ts", "--from", output, "--home", target);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Use --portable/);
  assert.ok(!existsSync(target));
  const restored = run("restore.ts", "--portable", "--from", output, "--home", target, "--digest", digest);
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /config\.yaml: "plugins\.computer\.executable"$/m);
  assert.match(restored.stdout, /Do not start Zorro yet\. Pending tasks.*checked them on the old host/);
  for (const { stdout, stderr } of [made, verified, restored]) {
    for (const text of [PRIVATE, SENSITIVE]) assert.ok(!`${stdout}${stderr}`.includes(text));
    // The names of settings are enough. Their values can be private.
    assert.doesNotMatch(stdout, /Chromium\.app|127\.0\.0\.1|homebrew|\/Users\/me/);
  }
  assert.deepEqual(pending(target), ["approve", "remind"]);
});
