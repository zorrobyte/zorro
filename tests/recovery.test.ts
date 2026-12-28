import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBackup, type Manifest, PLATFORM, RecoveryError, verifyBackup } from "../scripts/backup.ts";
import { restoreBackup } from "../scripts/restore.ts";
import { acquireLease } from "../src/lease.ts";

const scripts = join(import.meta.dirname, "../scripts");
const mode = (path: string) => statSync(path).mode & 0o777;
const refusal = (pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof RecoveryError, String(error));
  assert.match(error.message, pattern);
  return true;
};

function database(path: string, note: string, journal = "WAL") {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = ${journal}; CREATE TABLE IF NOT EXISTS notes (text TEXT)`);
  db.prepare("INSERT INTO notes VALUES (?)").run(note);
  return db;
}

function notes(path: string) {
  const db = new DatabaseSync(path);
  try {
    return db
      .prepare("SELECT text FROM notes")
      .all()
      .map((row) => row.text);
  } finally {
    db.close();
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zorro-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const output = join(root, "backup");
  for (const path of ["", "workspace", "workspace/.zorro", "workspace/.zorro/trash", "library"])
    mkdirSync(join(home, path), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.yaml"), "owner: Test\n", { mode: 0o644 });
  writeFileSync(join(home, "secrets.env"), "EXAMPLE_KEY=not-a-real-key\n", { mode: 0o600 });
  writeFileSync(join(home, "workspace", "Größe 1.md"), "hello");
  writeFileSync(join(home, "workspace", "run.sh"), "#!/bin/sh\n");
  chmodSync(join(home, "workspace", "run.sh"), 0o755);
  writeFileSync(join(home, "library", "empty"), "");
  database(join(home, "zorro.sqlite"), "first").close();
  /** No half-made folder may stay next to a home or a backup. */
  const leftovers = () => readdirSync(root).filter((name) => /\.(partial|restore)-/.test(name));
  return { root, home, output, leftovers };
}

/** Changes the manifest and makes its checksum fit, as someone who wants to misuse a restore would. */
function forge(output: string, change: (manifest: Manifest) => void) {
  const file = join(output, "manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  change(manifest);
  const text = JSON.stringify(manifest);
  writeFileSync(file, text);
  const digest = createHash("sha256").update(text).digest("hex");
  writeFileSync(join(output, "manifest.sha256"), `${digest}  manifest.json\n`);
}

test("a backup restores to a new place with its content and private permissions", async (t) => {
  const { root, home, output, leftovers } = fixture(t);
  linkSync(join(home, "workspace", "run.sh"), join(home, "library", "linked"));
  const made = await createBackup({ home, output });
  assert.equal(mode(output), 0o700);
  assert.equal(mode(join(output, "data", "secrets.env")), 0o600);
  assert.equal((await verifyBackup(output, made.digest)).digest, made.digest);

  const target = join(root, "restored");
  const { previous } = await restoreBackup({ from: output, home: target, digest: made.digest });
  assert.equal(previous, undefined);
  assert.equal(mode(target), 0o700);
  assert.equal(mode(join(target, "config.yaml")), 0o600);
  assert.equal(mode(join(target, "zorro.sqlite")), 0o600);
  assert.equal(mode(join(target, "workspace", "run.sh")), 0o700);
  assert.equal(readFileSync(join(target, "workspace", "Größe 1.md"), "utf8"), "hello");
  assert.equal(readFileSync(join(target, "library", "linked"), "utf8"), "#!/bin/sh\n");
  assert.equal(statSync(join(target, "library", "empty")).size, 0);
  assert.ok(statSync(join(target, "workspace", ".zorro", "trash")).isDirectory());
  assert.deepEqual(notes(join(target, "zorro.sqlite")), ["first"]);
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first"]);
  assert.deepEqual(leftovers(), []);
});

test("rows that are only in the write-ahead log after a crash are kept", async (t) => {
  const { root, home, output } = fixture(t);
  const other = join(root, "other.sqlite");
  const db = database(other, "in the log");
  try {
    assert.ok(statSync(`${other}-wal`).size > 0);
    copyFileSync(other, join(home, "specialists.sqlite"));
    copyFileSync(`${other}-wal`, join(home, "specialists.sqlite-wal"));
  } finally {
    db.close();
  }
  const { manifest } = await createBackup({ home, output });
  assert.ok(!manifest.entries.some(({ path }) => /-(wal|shm)$/.test(path)));
  await restoreBackup({ from: output, home: join(root, "restored") });
  assert.deepEqual(notes(join(root, "restored", "specialists.sqlite")), ["in the log"]);
});

test("Durable storage that is open but idle is refused, and can be backed up once closed", async (t) => {
  const { home, output, leftovers } = fixture(t);
  const storage = await openNodeSqliteStorage(join(home, "specialists.sqlite"));
  try {
    await assert.rejects(createBackup({ home, output }), refusal(/specialists\.sqlite is in use/));
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
  assert.ok(!existsSync(output));
  assert.deepEqual(leftovers(), []);
  await createBackup({ home, output });
});

test("another process with an idle database that has no log is found", async (t) => {
  const { home, output } = fixture(t);
  const file = join(home, "action-relay.sqlite");
  database(file, "relay", "DELETE").close();
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
       db.prepare("SELECT * FROM notes").all();
       console.log("ready");
       setInterval(() => db.isOpen, 1000);`,
      file,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const exited = once(child, "exit");
  try {
    await once(child.stdout, "data");
    const named = new RegExp(`in use by process .*\\b${child.pid}\\b`);
    await assert.rejects(createBackup({ home, output }), refusal(named));
  } finally {
    child.kill();
    await exited;
  }
  await createBackup({ home, output });
});

test("a complete backup keeps the unused database of an earlier version, whatever state and system it is from", async (t) => {
  const { root, home, output } = fixture(t);
  const old = { PG_VERSION: "18\n", "base/1": "facts", "postmaster.pid": "1\n" };
  for (const folder of ["base", "pg_notify"]) mkdirSync(join(home, "old-facts", folder), { recursive: true });
  for (const [path, content] of Object.entries(old)) writeFileSync(join(home, "old-facts", path), content);
  await createBackup({ home, output });
  // Nothing reads it any more, so it does not matter that it cannot run there.
  forge(output, (manifest) => {
    assert.equal(manifest.platform, PLATFORM);
    manifest.platform = "elsewhere-x64";
  });
  const target = join(root, "restored");
  await restoreBackup({ from: output, home: target });
  for (const [path, content] of Object.entries(old))
    assert.equal(readFileSync(join(target, "old-facts", path), "utf8"), content);
  assert.ok(statSync(join(target, "old-facts", "pg_notify")).isDirectory());
});

test("links in the home are refused, or left out and listed if the operator says so", async (t) => {
  const { root, home, output } = fixture(t);
  writeFileSync(join(root, "outside"), "outside");
  symlinkSync(join(root, "outside"), join(home, "workspace", "link"));
  symlinkSync(root, join(home, "workspace", "folder"));
  await assert.rejects(createBackup({ home, output }), refusal(/workspace\/link/));
  const { manifest } = await createBackup({ home, output, skipLinks: true });
  assert.deepEqual(manifest.skipped, ["workspace/folder", "workspace/link"]);
  assert.ok(!existsSync(join(output, "data", "workspace", "link")));

  renameSync(join(home, "zorro.sqlite"), join(root, "moved.sqlite"));
  symlinkSync(join(root, "moved.sqlite"), join(home, "zorro.sqlite"));
  await assert.rejects(
    createBackup({ home, output: join(root, "second"), skipLinks: true }),
    refusal(/not a regular file/),
  );
});

test("a backup never goes into the home or over something else", async (t) => {
  const { root, home, output } = fixture(t);
  await assert.rejects(createBackup({ home, output: join(home, "backup") }), refusal(/outside Zorro Home/));
  mkdirSync(output);
  await assert.rejects(createBackup({ home, output }), refusal(/already exists/));
  const plain = join(root, "plain");
  mkdirSync(plain);
  await assert.rejects(
    createBackup({ home: plain, output: join(root, "other") }),
    refusal(/does not look like a Zorro Home/),
  );
});

test("damage to a backup is found and leaves the existing home alone", async (t) => {
  const { root, home, output, leftovers } = fixture(t);
  const { digest } = await createBackup({ home, output });
  const data = join(output, "data");
  const broken: [RegExp, () => void, () => void][] = [
    [
      /config\.yaml.*does not match/,
      () => writeFileSync(join(data, "config.yaml"), "owner: Evil\n"),
      () => writeFileSync(join(data, "config.yaml"), "owner: Test\n"),
    ],
    [
      /unexpected item: "extra"/,
      () => writeFileSync(join(data, "extra"), ""),
      () => rmSync(join(data, "extra")),
    ],
    [
      /missing "secrets\.env"/,
      () => renameSync(join(data, "secrets.env"), join(root, "kept")),
      () => renameSync(join(root, "kept"), join(data, "secrets.env")),
    ],
    [
      /unexpected item: "secrets\.env"/,
      () => {
        renameSync(join(data, "secrets.env"), join(root, "kept"));
        symlinkSync(join(root, "kept"), join(data, "secrets.env"));
      },
      () => {
        rmSync(join(data, "secrets.env"));
        renameSync(join(root, "kept"), join(data, "secrets.env"));
      },
    ],
  ];
  for (const [message, damage, repair] of broken) {
    damage();
    await assert.rejects(restoreBackup({ from: output, home, replace: true }), refusal(message));
    repair();
    await verifyBackup(output, digest);
  }

  const file = join(output, "manifest.json");
  writeFileSync(file, `${readFileSync(file, "utf8")} `);
  await assert.rejects(verifyBackup(output), refusal(/does not match manifest\.sha256/));
  forge(output, (manifest) => {
    manifest.createdAt = "changed";
  });
  await verifyBackup(output);
  await assert.rejects(verifyBackup(output, digest), refusal(/digest you gave/));

  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first"]);
  assert.deepEqual(leftovers(), []);
});

test("a forged manifest cannot reach outside the restored home", async (t) => {
  const { root, home, output } = fixture(t);
  await createBackup({ home, output });
  const original = readFileSync(join(output, "manifest.json"), "utf8");
  const target = join(root, "restored");
  const unsafe = ["../escape", "/escape", "library/../../escape", "library//escape", "./escape", "", "a\0b"];
  for (const path of [...unsafe, "zorro.sqlite-wal"]) {
    writeFileSync(join(output, "manifest.json"), original);
    forge(output, ({ entries }) => {
      const entry = entries.find((item) => item.path === "config.yaml");
      assert.ok(entry);
      entry.path = path;
    });
    await assert.rejects(restoreBackup({ from: output, home: target }), refusal(/unsafe path/));
  }
  const changes: [RegExp, (manifest: Manifest) => void][] = [
    [/listed twice/, ({ entries }) => entries.push(entries[0]!)],
    [/has no folder/, ({ entries }) => entries.push({ path: "config.yaml/x", kind: "folder" })],
    [
      /wrong details/,
      ({ entries }) => {
        for (const entry of entries) if (entry.kind === "file") entry.mode = 0o4755;
      },
    ],
    [
      /unknown format/,
      (manifest) => {
        Object.assign(manifest, { version: 2 });
      },
    ],
  ];
  for (const [message, change] of changes) {
    writeFileSync(join(output, "manifest.json"), original);
    forge(output, change);
    await assert.rejects(restoreBackup({ from: output, home: target }), refusal(message));
  }
  assert.ok(!existsSync(target));
  assert.ok(!existsSync(join(root, "escape")));
});

test("an existing home is replaced only on request, and is kept", async (t) => {
  const { root, home, output, leftovers } = fixture(t);
  await createBackup({ home, output });
  database(join(home, "zorro.sqlite"), "second").close();
  await assert.rejects(restoreBackup({ from: output, home }), refusal(/not empty/));
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first", "second"]);

  const live = new DatabaseSync(join(home, "zorro.sqlite"));
  live.prepare("SELECT * FROM notes").all();
  try {
    await assert.rejects(restoreBackup({ from: output, home, replace: true }), refusal(/is in use/));
  } finally {
    live.close();
  }

  const { previous } = await restoreBackup({ from: output, home, replace: true });
  assert.ok(previous);
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first"]);
  assert.deepEqual(notes(join(previous, "zorro.sqlite")), ["first", "second"]);

  writeFileSync(join(home, "zorro.sqlite"), "this is not a database, but it has to be replaceable");
  await restoreBackup({ from: output, home, replace: true });
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first"]);

  const other = join(root, "other");
  mkdirSync(other);
  await restoreBackup({ from: output, home: other });
  assert.deepEqual(notes(join(other, "zorro.sqlite")), ["first"]);
  assert.deepEqual(leftovers(), []);
});

test("a restore refuses links, unrelated folders and overlapping places", async (t) => {
  const { root, home, output } = fixture(t);
  await createBackup({ home, output });
  const link = join(root, "link");
  symlinkSync(home, link);
  await assert.rejects(
    restoreBackup({ from: output, home: link, replace: true }),
    refusal(/is a link or a file/),
  );
  const documents = join(root, "documents");
  mkdirSync(documents);
  writeFileSync(join(documents, "letter.txt"), "keep me");
  await assert.rejects(
    restoreBackup({ from: output, home: documents, replace: true }),
    refusal(/does not look like a Zorro Home/),
  );
  assert.equal(readFileSync(join(documents, "letter.txt"), "utf8"), "keep me");
  await assert.rejects(
    restoreBackup({ from: output, home: join(output, "home") }),
    refusal(/inside each other/),
  );
});

test("a Zorro that has not opened a database yet is noticed too", async (t) => {
  const { home, output, leftovers } = fixture(t);
  await createBackup({ home, output });
  database(join(home, "zorro.sqlite"), "second").close();
  const release = acquireLease(home);
  try {
    await assert.rejects(createBackup({ home, output: `${output}-2` }), refusal(/already running/));
    await assert.rejects(restoreBackup({ from: output, home, replace: true }), refusal(/already running/));
  } finally {
    release();
  }
  assert.ok(!existsSync(`${output}-2`));
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first", "second"]);
  assert.deepEqual(leftovers(), []);

  const { manifest } = await createBackup({ home, output: `${output}-2` });
  assert.ok(!manifest.entries.some(({ path }) => path === "zorro.lock"));
  // Both the backup and the refusals gave the lease back.
  acquireLease(home)();
});

test("a backup from before the lease was left out still restores", async (t) => {
  const { root, home, output } = fixture(t);
  await createBackup({ home, output });
  writeFileSync(join(output, "data", "zorro.lock"), "1\n");
  forge(output, ({ entries }) =>
    entries.push({
      path: "zorro.lock",
      kind: "file",
      mode: 0o600,
      size: 2,
      sha256: createHash("sha256").update("1\n").digest("hex"),
    }),
  );
  const target = join(root, "restored");
  await restoreBackup({ from: output, home: target });
  acquireLease(target)();
});

/**
 * Restores over the home in a process of its own, where something happens at the given moves: 1 puts the old home aside,
 * 2 puts the new one in its place, 3 undoes the first. Only the moment is staged. The files and signals are real.
 */
function restoreWith(
  options: { from: string; home: string },
  events: Record<number, "kill" | "fail" | "start">,
) {
  const source = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const { options, events, restore, lease } = JSON.parse(process.env.RESTORE_TEST);
    const { acquireLease } = await import(lease);
    const rename = fs.rename;
    let moves = 0;
    fs.rename = async (from, to) => {
      const event = events[++moves];
      if (event === "kill") {
        process.kill(process.pid, "SIGKILL");
        await new Promise(() => {});
      }
      if (event === "fail") throw new Error("the disk went away");
      if (event === "start")
        try {
          acquireLease(options.home);
          console.log("Zorro started");
        } catch (error) {
          console.log(error.message);
        }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { restoreBackup } = await import(restore);
    await restoreBackup({ ...options, replace: true });
    console.log("moves: " + moves);`;
  const url = (path: string) => pathToFileURL(join(scripts, path)).href;
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    encoding: "utf8",
    env: {
      ...process.env,
      RESTORE_TEST: JSON.stringify({
        options,
        events,
        restore: url("restore.ts"),
        lease: url("../src/lease.ts"),
      }),
    },
  });
}

/** A backup of "first" and a home that has moved on to "second". */
async function occupied(t: TestContext) {
  const made = fixture(t);
  const { root, home, output } = made;
  await createBackup({ home, output });
  database(join(home, "zorro.sqlite"), "second").close();
  const aside = () => readdirSync(root).filter((name) => name.includes(".before-restore-"));
  return { ...made, aside };
}

test("Zorro cannot start on a home that is being replaced", async (t) => {
  const { root, home, output, leftovers, aside } = await occupied(t);
  const { status, stdout, stderr } = restoreWith({ from: output, home }, { 1: "start" });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /already running/);
  assert.doesNotMatch(stdout, /Zorro started/);
  assert.match(stdout, /^moves: 2$/m);
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first"]);
  assert.equal(aside().length, 1);
  assert.deepEqual(notes(join(root, aside()[0]!, "zorro.sqlite")), ["first", "second"]);
  assert.deepEqual(leftovers(), []);
});

test("a restore that is killed before the exchange leaves the home as it was", async (t) => {
  const { home, output, leftovers, aside } = await occupied(t);
  assert.equal(restoreWith({ from: output, home }, { 1: "kill" }).signal, "SIGKILL");
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first", "second"]);
  assert.deepEqual(aside(), []);
  assert.equal(leftovers().length, 1);

  // The lease went with the process, and what is left over is not in the way.
  await restoreBackup({ from: output, home, replace: true });
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first"]);
});

test("a restore that is killed during the exchange leaves the previous home whole", async (t) => {
  const { root, home, output, aside } = await occupied(t);
  assert.equal(restoreWith({ from: output, home }, { 2: "kill" }).signal, "SIGKILL");
  assert.ok(!existsSync(home));
  assert.equal(aside().length, 1);
  renameSync(join(root, aside()[0]!), home);
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first", "second"]);
  assert.equal(readFileSync(join(home, "secrets.env"), "utf8"), "EXAMPLE_KEY=not-a-real-key\n");
});

test("a failed exchange is undone, or says where the previous home is", async (t) => {
  const { root, home, output, leftovers, aside } = await occupied(t);
  const undone = restoreWith({ from: output, home }, { 2: "fail" });
  assert.equal(undone.status, 1);
  assert.match(undone.stderr, /the disk went away/);
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["first", "second"]);
  assert.deepEqual(aside(), []);
  assert.deepEqual(leftovers(), []);

  const stuck = restoreWith({ from: output, home }, { 2: "fail", 3: "fail" });
  assert.equal(stuck.status, 1);
  assert.equal(aside().length, 1);
  assert.match(stuck.stderr, /Your previous home is safe at/);
  assert.ok(stuck.stderr.includes(aside()[0]!));
  assert.ok(!existsSync(home));
  assert.deepEqual(notes(join(root, aside()[0]!, "zorro.sqlite")), ["first", "second"]);
  assert.deepEqual(leftovers(), []);
});

test("the commands back up, verify and restore", (t) => {
  const { root, home, output } = fixture(t);
  const target = join(root, "restored");
  const run = (script: string, ...args: string[]) =>
    spawnSync(process.execPath, [join(scripts, script), ...args], {
      encoding: "utf8",
      env: { ...process.env, ZORRO_HOME: home },
    });
  const made = run("backup.ts", "--output", output);
  assert.equal(made.status, 0, made.stderr);
  const digest = /^Digest: ([0-9a-f]{64})$/m.exec(made.stdout)?.[1];
  assert.ok(digest);
  assert.doesNotMatch(made.stdout, /not-a-real-key/);
  const verified = run("backup.ts", "--verify", output, "--digest", digest);
  assert.equal(verified.status, 0, verified.stderr);

  const refused = run("restore.ts", "--from", output);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--replace/);
  const restored = run("restore.ts", "--from", output, "--home", target, "--digest", digest);
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(notes(join(target, "zorro.sqlite")), ["first"]);
  for (const script of ["backup.ts", "restore.ts"]) {
    const usage = run(script);
    assert.equal(usage.status, 1);
    assert.match(usage.stderr, /^Usage:/);
  }
});
