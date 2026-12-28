import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { createBackup, RecoveryError } from "../scripts/backup.ts";
import { confirmation, resetHome } from "../scripts/reset.ts";
import { loadConfig } from "../src/config.ts";
import { acquireLease } from "../src/lease.ts";

const script = join(import.meta.dirname, "../scripts/reset.ts");
const project = realpathSync(join(import.meta.dirname, ".."));
const mode = (path: string) => statSync(path).mode & 0o777;
const refusal = (pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof RecoveryError, String(error));
  assert.match(error.message, pattern);
  return true;
};

function database(path: string, note: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS notes (text TEXT)");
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

/**
 * Every item below a folder with its mode and content, to show that nothing at all was changed. Links are not followed,
 * which the recursive option of readdir would do.
 */
function snapshot(folder: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(folder).sort()) {
    const path = join(folder, name);
    const stats = lstatSync(path);
    let content = "";
    if (stats.isSymbolicLink()) content = readlinkSync(path);
    else if (stats.isFile()) content = readFileSync(path, "base64");
    found.push(`${path} ${stats.mode} ${content}`);
    if (stats.isDirectory()) found.push(...snapshot(path));
  }
  return found;
}

const SETTINGS = {
  "config.yaml": "owner: Test\n",
  "secrets.env": "EXAMPLE_KEY=not-a-real-key\n",
  "app.env": "ZORRO_ACCESS_KEY=not-a-real-access-key\n",
  "backend.env": "ZORRO_ORIGIN=https://zorro.example.com\n",
};

function fixture(t: TestContext) {
  // The real path, because a reset refuses one that goes through a link, as the temporary folder of macOS does.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zorro-reset-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const outside = join(root, "outside");
  for (const path of [home, outside, join(home, "memory"), join(home, "workspace")]) mkdirSync(path);
  for (const [name, text] of Object.entries(SETTINGS)) writeFileSync(join(home, name), text, { mode: 0o644 });
  writeFileSync(join(home, "MEMORY.md"), "a fact\n");
  writeFileSync(join(home, "preferences.json"), "{}\n");
  writeFileSync(join(home, "memory", "2026-01-01.md"), "a day\n");
  writeFileSync(join(outside, "letter.txt"), "keep me");
  symlinkSync(outside, join(home, "workspace", "link"));
  database(join(home, "zorro.sqlite"), "old chat").close();
  chmodSync(home, 0o755);
  /** What a reset left next to the home: homes that were put aside, and unfinished new ones. */
  const aside = () => readdirSync(root).filter((name) => name.startsWith("home.before-reset-"));
  const leftovers = () => readdirSync(root).filter((name) => name.startsWith("home.reset-"));
  const assertUntouched = () => {
    assert.deepEqual(notes(join(home, "zorro.sqlite")), ["old chat"]);
    for (const [name, text] of Object.entries(SETTINGS))
      assert.equal(readFileSync(join(home, name), "utf8"), text);
    assert.equal(readFileSync(join(home, "MEMORY.md"), "utf8"), "a fact\n");
    assert.equal(readFileSync(join(home, "memory", "2026-01-01.md"), "utf8"), "a day\n");
    assert.deepEqual(aside(), []);
    assert.deepEqual(leftovers(), []);
  };
  return { root, home, outside, aside, leftovers, assertUntouched };
}

const reset = (home: string) => resetHome({ home, confirm: confirmation(home) });

test("without a confirmation nothing at all is written", async (t) => {
  const { root, home } = fixture(t);
  const before = snapshot(root);
  const plan = await resetHome({ home });
  assert.equal(plan.recovery, undefined);
  assert.deepEqual(plan.kept, Object.keys(SETTINGS));
  assert.deepEqual(plan.names, readdirSync(home).sort());
  assert.deepEqual(snapshot(root), before);
});

test("only the exact confirmation for this home counts", async (t) => {
  const { root, home } = fixture(t);
  const before = snapshot(root);
  const wrong = ["", "reset", home, `Reset ${home}`, `reset ${home} `, `reset ${home}/`, "reset /other"];
  for (const confirm of wrong)
    await assert.rejects(resetHome({ home, confirm }), refusal(/must be exactly: reset \//));
  assert.deepEqual(snapshot(root), before);
});

test("a reset puts the whole home aside and starts a new one with settings and keys", async (t) => {
  const { root, home, outside, aside, leftovers } = fixture(t);
  const { recovery } = await reset(home);
  assert.ok(recovery);
  assert.equal(dirname(recovery), root);
  assert.deepEqual(aside(), [basename(recovery)]);
  assert.deepEqual(leftovers(), []);

  assert.deepEqual(readdirSync(home).sort(), Object.keys(SETTINGS).sort());
  assert.equal(mode(home), 0o700);
  for (const [name, text] of Object.entries(SETTINGS)) {
    assert.equal(readFileSync(join(home, name), "utf8"), text);
    assert.equal(mode(join(home, name)), 0o600);
    assert.equal(readFileSync(join(recovery, name), "utf8"), text);
  }

  assert.equal(mode(recovery), 0o700);
  assert.deepEqual(notes(join(recovery, "zorro.sqlite")), ["old chat"]);
  assert.equal(readFileSync(join(recovery, "MEMORY.md"), "utf8"), "a fact\n");
  assert.equal(readFileSync(join(recovery, "preferences.json"), "utf8"), "{}\n");
  assert.equal(readFileSync(join(recovery, "memory", "2026-01-01.md"), "utf8"), "a day\n");
  // The link moved as a link. What it points to was neither copied nor changed.
  assert.equal(readlinkSync(join(recovery, "workspace", "link")), outside);
  assert.deepEqual(readdirSync(outside), ["letter.txt"]);
  assert.equal(readFileSync(join(outside, "letter.txt"), "utf8"), "keep me");

  assert.equal(loadConfig(home).config.owner, "Test");
  acquireLease(home)();
  acquireLease(recovery)();
});

test("a reset is undone by renaming the folder back", async (t) => {
  const { root, home, assertUntouched } = fixture(t);
  const { recovery } = await reset(home);
  assert.ok(recovery);
  renameSync(home, join(root, "new"));
  renameSync(recovery, home);
  assertUntouched();
});

test("missing settings are not made up, and a damaged database can be reset", async (t) => {
  const { home } = fixture(t);
  for (const name of ["secrets.env", "app.env", "backend.env"]) rmSync(join(home, name));
  writeFileSync(join(home, "zorro.sqlite"), "this is not a database");
  const { kept, recovery } = await reset(home);
  assert.ok(recovery);
  assert.deepEqual(kept, ["config.yaml"]);
  assert.deepEqual(readdirSync(home), ["config.yaml"]);
  assert.equal(readFileSync(join(recovery, "zorro.sqlite"), "utf8"), "this is not a database");
});

test("a home in use is refused", async (t) => {
  const { home, assertUntouched } = fixture(t);
  const release = acquireLease(home);
  try {
    await assert.rejects(reset(home), refusal(/already running/));
  } finally {
    release();
  }
  assertUntouched();

  const live = new DatabaseSync(join(home, "zorro.sqlite"));
  live.prepare("SELECT * FROM notes").all();
  try {
    await assert.rejects(reset(home), refusal(/zorro\.sqlite is in use/));
  } finally {
    live.close();
  }
  assertUntouched();
  // The refusals gave the lease back.
  acquireLease(home)();
});

test("paths that are relative, unclear, missing or go through a link are refused", async (t) => {
  const { root, home } = fixture(t);
  const link = join(root, "link");
  symlinkSync(home, link);
  const parent = join(root, "parent");
  symlinkSync(root, parent);
  const before = snapshot(root);
  const cases: [string, RegExp][] = [
    ["", /full path/],
    ["home", /full path/],
    ["~/.zorro", /full path/],
    [`${home}/`, /Write the path/],
    [`${root}/outside/../home`, /Write the path/],
    [join(root, "missing"), /does not exist/],
    [join(home, "config.yaml"), /is a link or a file/],
    [link, /is a link or a file/],
    [join(parent, "home"), /goes through a link/],
  ];
  for (const [path, message] of cases) await assert.rejects(reset(path), refusal(message));
  assert.deepEqual(snapshot(root), before);
});

test("the file system root and the project are refused", async () => {
  // Dry runs: even if a refusal were missing, these could not write.
  await assert.rejects(resetHome({ home: "/" }), refusal(/overlaps the Zorro program/));
  for (const path of [project, dirname(project), join(project, "scripts")])
    await assert.rejects(resetHome({ home: path }), refusal(/overlaps the Zorro program/));
});

test("folders that are not clearly a Zorro Home are refused", async (t) => {
  const { root, home, outside, assertUntouched } = fixture(t);
  await assert.rejects(reset(outside), refusal(/no regular file config\.yaml/));
  writeFileSync(join(outside, "config.yaml"), "name: something else\n");
  await assert.rejects(reset(outside), refusal(/no regular file zorro\.sqlite/));
  symlinkSync(join(home, "zorro.sqlite"), join(outside, "zorro.sqlite"));
  await assert.rejects(reset(outside), refusal(/no regular file zorro\.sqlite/));

  for (const name of [".git", "package.json", "manifest.sha256"]) {
    writeFileSync(join(home, name), "");
    await assert.rejects(reset(home), refusal(/may be something else/));
    rmSync(join(home, name));
  }
  assertUntouched();

  const output = join(root, "backup");
  await createBackup({ home, output, skipLinks: true });
  await assert.rejects(reset(join(output, "data")), refusal(/looks like a backup/));

  const { recovery } = await reset(home);
  assert.ok(recovery);
  await assert.rejects(reset(recovery), refusal(/put aside/));
  // The new home has not been used, so there is nothing to put aside yet.
  await assert.rejects(reset(home), refusal(/no regular file zorro\.sqlite/));
});

test("a setting or database that is a link is refused, not followed", async (t) => {
  const { home, outside, aside, leftovers } = fixture(t);
  renameSync(join(home, "secrets.env"), join(outside, "secrets.env"));
  symlinkSync(join(outside, "secrets.env"), join(home, "secrets.env"));
  await assert.rejects(reset(home), refusal(/secrets\.env is a link/));
  rmSync(join(home, "secrets.env"));

  symlinkSync(join(outside, "other.sqlite"), join(home, "specialists.sqlite"));
  await assert.rejects(reset(home), refusal(/specialists\.sqlite is not a regular file/));
  assert.ok(!existsSync(join(outside, "other.sqlite")));
  assert.equal(readFileSync(join(outside, "secrets.env"), "utf8"), SETTINGS["secrets.env"]);
  assert.deepEqual(aside(), []);
  assert.deepEqual(leftovers(), []);
});

/**
 * Resets the home in a process of its own, where something happens at the given moves: 1 puts the old home aside, 2 puts
 * the new one in its place, 3 undoes the first. Only the moment is staged. The files, locks and signals are real.
 */
function resetWith(home: string, events: Record<number, "kill" | "fail" | "start" | "occupy">) {
  const source = `
    import { mkdirSync, writeFileSync } from "node:fs";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const { home, events, reset, lease } = JSON.parse(process.env.RESET_TEST);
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
      if (event === "occupy") {
        mkdirSync(home);
        writeFileSync(home + "/config.yaml", "owner: Newcomer\\n");
      }
      if (event === "start")
        try {
          acquireLease(home);
          console.log("Zorro started");
        } catch (error) {
          console.log(error.message);
        }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { confirmation, resetHome } = await import(reset);
    await resetHome({ home, confirm: confirmation(home) });
    console.log("moves: " + moves);`;
  const url = (path: string) => pathToFileURL(path).href;
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    encoding: "utf8",
    env: {
      ...process.env,
      RESET_TEST: JSON.stringify({
        home,
        events,
        reset: url(script),
        lease: url(join(project, "src/lease.ts")),
      }),
    },
  });
}

test("Zorro cannot start on a home that is being reset", (t) => {
  const { home, aside } = fixture(t);
  const { status, stdout, stderr } = resetWith(home, { 1: "start" });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /already running/);
  assert.doesNotMatch(stdout, /Zorro started/);
  assert.match(stdout, /^moves: 2$/m);
  assert.equal(aside().length, 1);
});

test("a failure before or during the exchange leaves the home as it was", (t) => {
  const { home, assertUntouched } = fixture(t);
  const early = resetWith(home, { 1: "fail" });
  assert.equal(early.status, 1);
  assert.match(early.stderr, /the disk went away/);
  assertUntouched();

  const undone = resetWith(home, { 2: "fail" });
  assert.equal(undone.status, 1);
  assert.match(undone.stderr, /failed and was undone: the disk went away/);
  assertUntouched();
});

test("if a failure cannot be undone, the message says where everything is", (t) => {
  const { root, home, aside, leftovers, assertUntouched } = fixture(t);
  const stuck = resetWith(home, { 2: "fail", 3: "fail" });
  assert.equal(stuck.status, 1);
  assert.equal(aside().length, 1);
  const recovery = join(root, aside()[0]!);
  assert.ok(stuck.stderr.includes(`Your whole home is at ${recovery}`), stuck.stderr);
  assert.match(stuck.stderr, /the disk went away/);
  assert.ok(!existsSync(home));
  assert.deepEqual(leftovers(), []);
  renameSync(recovery, home);
  assertUntouched();
});

test("a home that appears during the exchange is not overwritten", (t) => {
  const { root, home, aside, leftovers } = fixture(t);
  const { status, stderr } = resetWith(home, { 2: "occupy" });
  assert.equal(status, 1);
  assert.equal(aside().length, 1);
  const recovery = join(root, aside()[0]!);
  assert.ok(stderr.includes(`Your whole home is at ${recovery}`), stderr);
  assert.equal(readFileSync(join(home, "config.yaml"), "utf8"), "owner: Newcomer\n");
  assert.deepEqual(notes(join(recovery, "zorro.sqlite")), ["old chat"]);
  assert.deepEqual(leftovers(), []);
});

test("a reset that is killed loses nothing", async (t) => {
  const { root, home, aside, leftovers } = fixture(t);
  assert.equal(resetWith(home, { 1: "kill" }).signal, "SIGKILL");
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["old chat"]);
  assert.deepEqual(aside(), []);
  assert.equal(leftovers().length, 1);
  assert.equal(mode(join(root, leftovers()[0]!)), 0o700);

  assert.equal(resetWith(home, { 2: "kill" }).signal, "SIGKILL");
  assert.ok(!existsSync(home));
  assert.equal(aside().length, 1);
  renameSync(join(root, aside()[0]!), home);
  assert.deepEqual(notes(join(home, "zorro.sqlite")), ["old chat"]);

  // The lease went with the process, and what is left over is not in the way.
  const { recovery } = await reset(home);
  assert.ok(recovery);
});

test("the command needs a named home, shows a dry run first and resets when confirmed", (t) => {
  const { root, home, outside, aside } = fixture(t);
  const run = (args: string[], variables: Record<string, string> = {}) => {
    const { ZORRO_HOME: _, ...env } = process.env;
    return spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      // Not the real home folder, whatever happens.
      env: { ...env, HOME: outside, ...variables },
    });
  };
  const before = snapshot(root);
  const confirmed = ["--home", home, "--confirm", confirmation(home)];
  const refused: [string[], Record<string, string>, RegExp][] = [
    [[], {}, /^Usage:/],
    [[], { ZORRO_HOME: "" }, /^Usage:/],
    [["--confirm", confirmation(home)], {}, /^Usage:/],
    [["--home", home], { ZORRO_HOME: outside }, /name different folders/],
    [["--home", home, "--force"], {}, /--force/],
    [["--home", home, "--confirm", "yes"], {}, /must be exactly/],
    [confirmed, { HOME: home }, /contains your home folder/],
    [confirmed, { HOME: join(home, "workspace") }, /contains your home folder/],
  ];
  for (const [args, variables, message] of refused) {
    const { status, stderr } = run(args, variables);
    assert.equal(status, 1);
    assert.match(stderr, message);
  }

  const dry = run([], { ZORRO_HOME: home });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^Dry run\. Nothing was changed/);
  for (const name of readdirSync(home)) assert.ok(dry.stdout.includes(JSON.stringify(name)));
  assert.ok(dry.stdout.includes(`--confirm "${confirmation(home)}"`));
  assert.deepEqual(snapshot(root), before);

  const done = run(confirmed, { ZORRO_HOME: home });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(aside().length, 1);
  assert.ok(done.stdout.includes(join(root, aside()[0]!)));
  assert.doesNotMatch(dry.stdout + done.stdout, /not-a-real/);
});
