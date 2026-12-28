/** The release archive: what is in it, that it can be built again, and that an unpacked copy runs on its own. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { gateway } from "../app/gateway.ts";
import { RecoveryError } from "../scripts/backup.ts";
import { buildRelease, verifyRelease } from "../scripts/release.ts";
import { serve } from "../src/server.ts";

const ROOT = join(import.meta.dirname, "..");
const refusal = (pattern: RegExp) => (error: unknown) => {
  assert.ok(error instanceof RecoveryError, String(error));
  assert.match(error.message, pattern);
  return true;
};
/** The build refused this one file, and nothing else. */
const refusesOnly = (path: string) => (error: unknown) => {
  assert.ok(error instanceof RecoveryError, String(error));
  assert.ok(error.message.endsWith(`:\n  "${path}"`), error.message);
  return true;
};

/** A folder for one test. The processes in `children` end before it is removed. */
function temporary(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zorro-release-")));
  const children: ChildProcess[] = [];
  t.after(async () => {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, children };
}

const PROJECT: Record<string, string> = {
  LICENSE: "MIT License\n",
  "README.md": "# Example\n",
  "app/README.md": "# App\n",
  "app/main.ts": "export {};\n",
  "app/public/page.html": "<!doctype html><title>Größe</title>\n",
  "deploy/Caddyfile.example": "zorro.example.com {\n}\n",
  "deploy/Caddyfile.pages.example": "pages.example.com {\n}\n",
  "deploy/linux.md": "# Linux\n",
  "deploy/reset.md": "# Reset\n",
  "package-lock.json": "{}\n",
  "package.json": '{ "name": "zorro", "version": "1.2.3" }\n',
  "plugins/chat/index.ts": "",
  "plugins/memory/encode.py": "import sys\n",
  "plugins/speech/transcribe.py": "import json\n",
  "scripts/doctor.ts": "export {};\n",
  "scripts/release.ts": "export {};\n",
  "scripts/reset.ts": "export {};\n",
  // Exactly one block of the archive, which needs no padding.
  "src/main.ts": `${"x".repeat(511)}\n`,
};
/** What a working copy also has, and nobody else should get. */
const PRIVATE: Record<string, string> = {
  ".zorro/config.yaml": "owner: Private\n",
  "node_modules/example/index.js": "",
  "secrets.env": "EXAMPLE_KEY=not-a-real-key\n",
  "tests/example.test.ts": "",
  "zorro.sqlite": "",
};

function write(folder: string, files: [string, string][]) {
  for (const [path, text] of files) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}

function project(root: string, name = "project") {
  const source = join(root, name);
  write(source, Object.entries({ ...PROJECT, ...PRIVATE }));
  return source;
}

/** Unpacks an archive with the system's tar into a new folder, and returns the release in it. */
function unpack(archive: string, folder: string) {
  mkdirSync(folder);
  const { status, stderr } = spawnSync("tar", ["-xf", archive, "-C", folder], { encoding: "utf8" });
  assert.equal(status, 0, stderr);
  assert.deepEqual(readdirSync(folder), [basename(archive, ".tar")]);
  return join(folder, basename(archive, ".tar"));
}

/** The headers of an archive, read without the code that wrote them. */
function headers(archive: string) {
  const bytes = readFileSync(archive);
  const found: { path: string; type: string; mode: string; owner: string; names: string }[] = [];
  let offset = 0;
  while (bytes[offset]) {
    const field = (start: number, length: number) =>
      bytes.toString("utf8", offset + start, offset + start + length).split("\0")[0]!;
    found.push({
      path: field(0, 100),
      type: field(156, 1),
      mode: field(100, 8),
      owner: `${field(108, 8)}:${field(116, 8)}`,
      names: field(265, 64),
    });
    offset += 512 * (1 + Math.ceil(Number.parseInt(field(124, 12), 8) / 512));
  }
  assert.ok(bytes.subarray(offset).every((byte) => byte === 0));
  assert.equal(bytes.length - offset, 1024);
  return found;
}

test("the same source gives the same archive, whatever its dates, permissions and order", async (t) => {
  const { root } = temporary(t);
  const first = await buildRelease({ source: project(root), output: join(root, "one") });

  const other = join(root, "elsewhere");
  write(other, Object.entries(PROJECT).reverse());
  chmodSync(join(other, "src/main.ts"), 0o700);
  utimesSync(join(other, "README.md"), 1, 1);
  const second = await buildRelease({ source: other, output: join(root, "two") });

  assert.equal(second.name, first.name);
  assert.match(first.name, /^zorro-1\.2\.3-[0-9a-f]{12}$/);
  const bytes = readFileSync(first.archive);
  assert.ok(bytes.equals(readFileSync(second.archive)));
  assert.equal(first.digest, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(readFileSync(`${first.archive}.sha256`, "utf8"), `${first.digest}  ${first.name}.tar\n`);

  appendFileSync(join(other, "src/main.ts"), "\n");
  const changed = await buildRelease({ source: other, output: join(root, "three") });
  assert.notEqual(changed.name, first.name);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.includes(".partial-")),
    [],
  );
});

test("an archive has plain files only, and nothing of the owner or the host", async (t) => {
  const { root } = temporary(t);
  const { archive, name } = await buildRelease({ source: project(root), output: join(root, "release") });
  const found = headers(archive);
  assert.deepEqual(
    found.map(({ path }) => path),
    [...Object.keys(PROJECT).sort(), "release.json"].map((path) => `${name}/${path}`),
  );
  for (const { path, type, mode, owner, names } of found)
    assert.deepEqual([type, mode, owner, names], ["0", "0000644", "0000000:0000000", ""], path);
  const text = readFileSync(archive, "utf8");
  for (const secret of [root, "not-a-real-key", "owner: Private"]) assert.ok(!text.includes(secret), secret);

  const folder = unpack(archive, join(root, "clean"));
  for (const [path, content] of Object.entries(PROJECT))
    assert.equal(readFileSync(join(folder, path), "utf8"), content, path);
  assert.deepEqual(await verifyRelease(folder), { name, files: Object.keys(PROJECT).length });
});

test("anything unexpected in a packed folder stops the build", async (t) => {
  const { root } = temporary(t);
  const source = project(root);
  const output = join(root, "release");
  const build = () => buildRelease({ source, output });
  const unexpected = [
    "app/NOTES.md",
    "app/README.md.bak",
    "app/public/.env",
    "app/public/README.md",
    "deploy/reset.md.bak",
    "deploy/reset.sh",
    "deploy/reset.ts",
    "plugins/chat/notes.sqlite",
    "scripts/README.md",
    "scripts/check-chat.ts",
    "scripts/check-chats.js",
    "scripts/check-chats.test.ts",
    "scripts/check-chats.ts.bak",
    "scripts/check-memory.js",
    "scripts/check-other.ts",
    "scripts/check.ts",
    "scripts/doctor-helper.ts",
    "scripts/mine.ts",
    "scripts/reset-all.ts",
    "scripts/reset.js",
    "scripts/reset.md",
    "scripts/reset.test.ts",
    "scripts/reset.ts.bak",
    "scripts/uninstall.ts",
    "src/README.md",
    "src/secrets.env",
  ];
  for (const path of unexpected) {
    writeFileSync(join(source, path), "");
    await assert.rejects(build(), refusesOnly(path));
    rmSync(join(source, path));
  }

  writeFileSync(join(root, "outside.ts"), "");
  symlinkSync(join(root, "outside.ts"), join(source, "src/linked.ts"));
  symlinkSync(root, join(source, "plugins/linked"));
  await assert.rejects(build(), refusal(/"plugins\/linked"\n {2}"src\/linked\.ts"/));
  rmSync(join(source, "src/linked.ts"));
  rmSync(join(source, "plugins/linked"));
  for (const path of ["deploy/reset.md", "scripts/reset.ts"]) {
    rmSync(join(source, path));
    symlinkSync(join(root, "outside.ts"), join(source, path));
    await assert.rejects(build(), refusesOnly(path));
    rmSync(join(source, path));
    writeFileSync(join(source, path), PROJECT[path]!);
  }

  renameSync(join(source, "package-lock.json"), join(root, "kept"));
  await assert.rejects(build(), refusal(/package-lock\.json is missing/));
  renameSync(join(root, "kept"), join(source, "package-lock.json"));

  await assert.rejects(
    buildRelease({ source, output: join(source, "release") }),
    refusal(/outside the project/),
  );
  assert.ok(!existsSync(output));
  await build();
  await assert.rejects(build(), refusal(/already exists/));
});

test("the two Python helpers and the two example proxies are packed, and nothing like them", async (t) => {
  const { root } = temporary(t);
  const source = project(root);
  const special = [
    "deploy/Caddyfile.example",
    "deploy/Caddyfile.pages.example",
    "plugins/memory/encode.py",
    "plugins/speech/transcribe.py",
  ];
  /** Builds and unpacks a release, and returns its files of the kinds that only these four have. */
  const packed = async (name: string) => {
    const { archive, release } = await buildRelease({ source, output: join(root, name) });
    const folder = unpack(archive, join(root, `${name}-unpacked`));
    assert.equal((await verifyRelease(folder)).files, release.files.length);
    assert.equal(readFileSync(join(folder, "LICENSE"), "utf8"), PROJECT.LICENSE);
    const found = release.files
      .map(({ path }) => path)
      .filter((path) => path !== "LICENSE" && !/\.(html|json|md|ts)$/.test(path));
    for (const path of found) assert.equal(readFileSync(join(folder, path), "utf8"), PROJECT[path], path);
    return found;
  };
  assert.deepEqual(await packed("with"), special);

  const others = [
    "app/public/app.js.map",
    "deploy/.env",
    "deploy/Caddyfile",
    "deploy/Caddyfile.other.example",
    "deploy/Caddyfile.pages",
    "deploy/Caddyfile.pages.example.bak",
    "deploy/pages/Caddyfile.pages.example",
    "deploy/transcribe.py",
    "plugins/chat/encode.py",
    "plugins/chat/transcribe.py",
    "plugins/memory/Encode.py.bak",
    "plugins/memory/__pycache__/encode.cpython-313.pyc",
    "plugins/memory/other.py",
    "plugins/memory/transcribe.py",
    "plugins/speech/.env",
    "plugins/speech/__pycache__/transcribe.cpython-313.pyc",
    "plugins/speech/client.js.map",
    "plugins/speech/encode.py",
    "plugins/speech/model/transcribe.py",
    "plugins/speech/other.py",
    "plugins/speech/recording.wav",
    "plugins/speech/requirements.txt",
    "plugins/speech/transcribe.py.bak",
    "plugins/speech/transcribe.pyc",
    "plugins/speech/weights.safetensors",
    "plugins/transcribe.py",
    "scripts/encode.py",
    "scripts/transcribe.py",
    "src/transcribe.py",
  ];
  for (const path of others) {
    write(source, [[path, ""]]);
    await assert.rejects(packed("refused"), refusesOnly(path));
    rmSync(join(source, path));
  }

  // The right name is not enough for a link, wherever it leads.
  const outside = join(root, "outside");
  writeFileSync(outside, "");
  for (const path of special) {
    rmSync(join(source, path));
    symlinkSync(outside, join(source, path));
    await assert.rejects(packed("refused"), refusesOnly(path));
    rmSync(join(source, path));
  }
  assert.ok(!existsSync(join(root, "refused")));
  assert.deepEqual(await packed("without"), []);
});

test("the checks of chats and memory are packed when they are there, and each is optional", async (t) => {
  const { root } = temporary(t);
  const source = project(root);
  const chats = "scripts/check-chats.ts";
  const memory = "scripts/check-memory.ts";
  const packed = async (name: string) => {
    const { archive, release } = await buildRelease({ source, output: join(root, name) });
    const folder = unpack(archive, join(root, `${name}-unpacked`));
    assert.equal((await verifyRelease(folder)).files, release.files.length);
    return release.files.map(({ path }) => path);
  };
  assert.deepEqual(await packed("without"), Object.keys(PROJECT).sort());
  for (const [name, checks] of Object.entries({ chats: [chats], memory: [memory], both: [chats, memory] })) {
    for (const check of checks) write(source, [[check, "export {};\n"]]);
    assert.deepEqual(await packed(name), [...Object.keys(PROJECT), ...checks].sort(), name);
    for (const check of checks) rmSync(join(source, check));
  }
});

test("a key in a packed file stops the build and is not repeated", async (t) => {
  const { root } = temporary(t);
  const source = project(root);
  const build = (name: string) => buildRelease({ source, output: join(root, name) });
  const value = "aB3-".repeat(10);
  const pasted: [string, string][] = [
    ["README.md", `ZORRO_ACCESS_KEY=${value}\n`],
    ["deploy/linux.md", `    export COMPOSIO_API_KEY="${value}"\n`],
    ["deploy/Caddyfile.pages.example", `DNS_API_TOKEN=${value}\n`],
    ["plugins/speech/transcribe.py", `token = "hf_${value}"\n`],
    ["src/main.ts", `const key = "sk-${value}";\n`],
    ["plugins/chat/index.ts", `/* -----BEGIN PRIVATE KEY-----\n${value} */\n`],
  ];
  for (const [path, text] of pasted) {
    writeFileSync(join(source, path), text);
    await assert.rejects(build("refused"), (error: unknown) => {
      assert.ok(!String(error).includes(value));
      return refusesOnly(path)(error);
    });
    writeFileSync(join(source, path), PROJECT[path]!);
  }
  assert.ok(!existsSync(join(root, "refused")));

  // What a guide writes in place of a key is fine.
  writeFileSync(join(source, "README.md"), "ZORRO_ACCESS_KEY=replace-with-the-key\n");
  await build("release");
});

test("damage to an unpacked release is found", async (t) => {
  const { root } = temporary(t);
  const { archive, name } = await buildRelease({ source: project(root), output: join(root, "release") });
  const folder = unpack(archive, join(root, "clean"));
  const main = join(folder, "src/main.ts");
  const original = readFileSync(main);
  const kept = join(root, "kept");
  const broken: [RegExp, () => void, () => void][] = [
    [
      /"src\/main\.ts" does not match/,
      () => writeFileSync(main, "y".repeat(original.length)),
      () => writeFileSync(main, original),
    ],
    [/Missing[\s\S]*"src\/main\.ts"/, () => renameSync(main, kept), () => renameSync(kept, main)],
    [
      /Not part[\s\S]*"src\/main\.ts"/,
      () => {
        renameSync(main, kept);
        symlinkSync(kept, main);
      },
      () => {
        rmSync(main);
        renameSync(kept, main);
      },
    ],
    [
      /Not part[\s\S]*"plugins\/extra\/index\.ts"/,
      () => write(folder, [["plugins/extra/index.ts", ""]]),
      () => rmSync(join(folder, "plugins/extra"), { recursive: true }),
    ],
  ];
  for (const [message, damage, repair] of broken) {
    damage();
    await assert.rejects(verifyRelease(folder), refusal(message));
    repair();
    assert.equal((await verifyRelease(folder)).name, name);
  }

  // A list that was changed to fit gives the release another name.
  const list = join(folder, "release.json");
  writeFileSync(main, "changed\n");
  const manifest = JSON.parse(readFileSync(list, "utf8"));
  const entry = manifest.files.find(({ path }: { path: string }) => path === "src/main.ts");
  entry.size = 8;
  entry.sha256 = createHash("sha256").update("changed\n").digest("hex");
  writeFileSync(list, JSON.stringify(manifest));
  assert.notEqual((await verifyRelease(folder)).name, name);

  manifest.files.push({ ...entry, path: "../../kept" });
  writeFileSync(kept, "changed\n");
  writeFileSync(list, JSON.stringify(manifest));
  await assert.rejects(verifyRelease(folder), refusal(/Missing[\s\S]*"\.\.\/\.\.\/kept"/));
  writeFileSync(list, "{}");
  await assert.rejects(verifyRelease(folder), refusal(/unknown format/));
  await assert.rejects(verifyRelease(join(root, "release")), refusal(/not an unpacked release/));
});

/** Runs the doctor of an unpacked release, with only these variables, and returns its report. */
function examine(folder: string, home: string, env: Record<string, string>) {
  const { stdout, stderr } = spawnSync(process.execPath, ["scripts/doctor.ts", "--json", "--home", home], {
    cwd: folder,
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  assert.ok(stdout, stderr);
  const report = JSON.parse(stdout) as { format: string; checks: { id: string; state: string }[] };
  assert.equal(report.format, "zorro-doctor");
  return Object.fromEntries(report.checks.map(({ id, state }) => [id, state]));
}

test("a release of this project can check itself and build itself again before npm ci", async (t) => {
  const { root } = temporary(t);
  const { archive, name, release } = await buildRelease({ output: join(root, "release") });
  const paths = release.files.map(({ path }) => path);
  for (const path of readdirSync(join(ROOT, "app/public")).filter((file) => file !== ".DS_Store"))
    assert.ok(paths.includes(`app/public/${path}`), path);
  assert.deepEqual(
    [...new Set(paths.map((path) => path.split("/")[0]))],
    [
      "LICENSE",
      "README.md",
      "app",
      "deploy",
      "package-lock.json",
      "package.json",
      "plugins",
      "scripts",
      "src",
    ],
  );
  const optional = [
    "deploy/Caddyfile.pages.example",
    "plugins/memory/encode.py",
    "plugins/speech/transcribe.py",
    "scripts/check-chats.ts",
    "scripts/check-memory.ts",
  ];
  for (const path of optional) assert.equal(paths.includes(path), existsSync(join(ROOT, path)), path);
  assert.deepEqual(
    paths.filter((path) => path.startsWith("scripts/") && !optional.includes(path)),
    ["backup", "docker-init", "doctor", "release", "reset", "restore"].map(
      (script) => `scripts/${script}.ts`,
    ),
  );

  const folder = unpack(archive, join(root, "clean"));
  // Without warnings, because Node can announce that SQLite is experimental.
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--no-warnings", "scripts/release.ts", ...args], {
      cwd: folder,
      encoding: "utf8",
    });
  const verified = run("--verify", ".");
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(verified.stdout, `${name} is intact: ${paths.length} files.\n`);
  const again = run("--output", join(root, "again"));
  assert.equal(again.status, 0, again.stderr);
  assert.ok(readFileSync(join(root, "again", `${name}.tar`)).equals(readFileSync(archive)));

  const missing = join(root, "no-home");
  const checks = examine(folder, missing, { HOME: root });
  for (const id of ["packages", "home", "config"]) assert.equal(checks[id], "fail", id);
  assert.equal(checks.gateway, "ok");
  assert.ok(!existsSync(missing));

  // The reset runs from the release too. Without a confirmation it only looks.
  const used = join(root, "used-home");
  write(used, [
    ["config.yaml", "owner: Test\n"],
    ["zorro.sqlite", ""],
  ]);
  const dry = spawnSync(process.execPath, ["--no-warnings", "scripts/reset.ts", "--home", used], {
    cwd: folder,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root },
  });
  // The home folder in HOME contains this home, which is fine. Only the other way round is refused.
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^Dry run\. Nothing was changed/);
  assert.deepEqual(readdirSync(used).sort(), ["config.yaml", "zorro.sqlite"]);
  assert.deepEqual(
    readdirSync(root).filter((file) => file.startsWith("used-home")),
    ["used-home"],
  );

  appendFileSync(join(folder, "src/main.ts"), "\n");
  const refused = run("--verify", ".");
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, '"src/main.ts" does not match the manifest.\n');
  const usage = run();
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /^Usage:/);
});

/** The anchors that a Markdown file has for links to its headings. */
function anchors(text: string) {
  const prose = text.replace(/^```[\s\S]*?^```$/gm, "").toLowerCase();
  const headings = Array.from(prose.matchAll(/^#+ (.+)$/gm), (match) => match[1]!);
  return headings.map((heading) => heading.replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-"));
}

test("the guides in a release link to what exists, and name commands that are there", async (t) => {
  const { root } = temporary(t);
  const { release } = await buildRelease({ output: join(root, "release") });
  const paths = new Set(release.files.map(({ path }) => path));
  const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
  const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  // What npm starts is packed too. The tests are not, and start with an option.
  for (const [name, command] of Object.entries(scripts))
    for (const [, path] of command.matchAll(/\bnode ([\w/-]+\.ts)/g)) assert.ok(paths.has(path!), name);

  // README.md also has commands for the parts that stay behind, so only its links are checked.
  const guides = [...paths].filter((path) => path.endsWith(".md") && path !== "README.md");
  for (const guide of ["app/README.md", "deploy/linux.md", "deploy/reset.md", "plugins/memory/README.md"])
    assert.ok(guides.includes(guide), guide);
  assert.ok(read("README.md").includes("](deploy/reset.md)"));
  for (const guide of ["README.md", ...guides])
    for (const [, target] of read(guide).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(target!)) continue;
      const [file, anchor] = target!.split("#");
      const path = file ? join(dirname(guide), file) : guide;
      // linux.md says that these three stay behind.
      assert.ok(paths.has(path) || /^(desktop|docs|mobile)\//.test(path), `${guide}: ${target}`);
      assert.ok(existsSync(join(ROOT, path)), `${guide}: ${target}`);
      if (anchor) assert.ok(anchors(read(path)).includes(anchor), `${guide}: ${target}`);
    }
  for (const guide of guides) {
    for (const [, path] of read(guide).matchAll(/\bnode (?:~\/zorro\/)?((?:app|scripts|src)\/[\w-]+\.ts)/g))
      assert.ok(paths.has(path!), `${guide}: ${path}`);
    for (const [, name] of read(guide).matchAll(/\bnpm run ([\w:-]+)/g))
      assert.ok(Object.hasOwn(scripts, name!), `${guide}: ${name}`);
  }
});

function portOf(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

/** A server that ends with the test. */
async function listen(t: TestContext, handler: (request: Request) => Response | Promise<Response>) {
  const server = await serve(0, handler);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return portOf(server);
}

test("the example proxy leads to the app only, and takes what the backend takes", async (t) => {
  const caddy = readFileSync(join(ROOT, "deploy/Caddyfile.example"), "utf8");
  assert.deepEqual(
    Array.from(caddy.matchAll(/^\s*reverse_proxy (\S+)/gm), ([, target]) => target),
    ["127.0.0.1:7802"],
  );
  const limits = Object.fromEntries(
    Array.from(caddy.matchAll(/request_body @(\w+) \{\s*max_size (\d+)MiB\s/g), ([, name, size]) => [
      name!,
      Number(size),
    ]),
  );
  assert.deepEqual(limits, { attachments: 201, files: 101, other: 8 });

  const port = await listen(t, async (request) => {
    const { byteLength } = await request.arrayBuffer();
    return new Response(String(byteLength));
  });
  const send = (size: number) =>
    fetch(`http://127.0.0.1:${port}/library/save`, { method: "POST", body: Buffer.alloc(size) });
  const most = limits.other! * 1024 * 1024;
  assert.equal(await (await send(most)).text(), String(most));
  assert.equal((await send(most + 1)).status, 413);
});

test("the app does not pass on a signed trigger, in remote mode or on this machine", async (t) => {
  const seen: Headers[] = [];
  const port = await listen(t, (request) => {
    seen.push(request.headers);
    return new Response("reached");
  });
  const origin = "https://zorro.example.com";
  const key = "test-access-key-".repeat(3);
  const deliver = (app: ReturnType<typeof gateway>, address: string, headers: Record<string, string> = {}) =>
    app(
      new Request(`${address}/triggers/composio`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": "msg_1",
          "webhook-timestamp": "1750000000",
          "webhook-signature": "v1,c2lnbmF0dXJl",
          ...headers,
        },
        body: "{}",
      }),
    );

  const remote = gateway(port, origin, key);
  assert.equal((await deliver(remote, origin)).status, 403);
  assert.equal((await deliver(remote, origin, { origin })).status, 401);
  assert.equal(seen.length, 0);

  // Even the owner's own browser or a program on this machine gets it there only without its signature.
  const login = await remote(
    new Request(`${origin}/session`, { method: "POST", headers: { origin }, body: `key=${key}` }),
  );
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal(await (await deliver(remote, origin, { origin, cookie })).text(), "reached");
  assert.equal(await (await deliver(gateway(port), "http://127.0.0.1:7802")).text(), "reached");
  assert.equal(seen.length, 2);
  for (const headers of seen) {
    assert.equal(headers.get("content-type"), "application/json");
    assert.deepEqual(
      [...headers.keys()].filter((name) => name.startsWith("webhook-")),
      [],
    );
  }
});

/** Two different ports that were free a moment ago. */
async function freePorts() {
  const servers = [await serve(0, () => new Response()), await serve(0, () => new Response())];
  const [first, second] = servers.map(portOf);
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  return { port: first!, front: second! };
}

test("an unpacked release runs as its units say, and another copy takes over the same home", {
  timeout: 120_000,
}, async (t) => {
  const { root, children } = temporary(t);
  const { archive } = await buildRelease({ output: join(root, "release") });
  const copies = ["old", "new"].map((folder) => unpack(archive, join(root, folder)));
  // Stands in for npm ci, which needs the network.
  for (const copy of copies) symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"), "dir");

  const { port, front } = await freePorts();
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  // JSON is YAML too. No model is there to answer, and nothing asks it.
  const config = JSON.stringify({
    owner: "Owner",
    timezone: "UTC",
    port,
    model: "none/none",
    providers: {
      none: {
        baseUrl: "http://127.0.0.1:9/v1",
        key: "ZORRO_TEST_KEY",
        models: [{ id: "none", context: 65536 }],
      },
    },
    // Both would ask the model on their own, and there is none.
    plugins: { memory: false, proactive: { settings: { enabled: false } } },
  });
  writeFileSync(join(home, "config.yaml"), config);

  /** The link that the units take for the project folder. */
  const current = join(root, "zorro");
  /** Starts what a unit names, with its own variables, and waits until it says that it is ready. */
  const start = async (name: string, ready: string, env: Record<string, string>) => {
    const unit = readFileSync(join(current, "deploy", `zorro-${name}.service`), "utf8");
    const script = /^ExecStart=\/usr\/bin\/env node (\S+)$/m.exec(unit)?.[1];
    assert.ok(script, unit);
    const own = Array.from(unit.matchAll(/^Environment=(ZORRO_\w+)=(.*)$/gm), (match) => match.slice(1));
    const child = spawn(process.execPath, [script], {
      cwd: current,
      // Nothing else is inherited, so no variable of this machine switches on a connector or remote mode.
      env: { PATH: process.env.PATH, HOME: root, ...Object.fromEntries(own), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    const exited = once(child, "exit");
    let output = "";
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes(ready)) resolve();
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      child.once("close", () => reject(new Error(`${script} ended before it was ready:\n${output}`)));
    });
    return async () => {
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null], output);
    };
  };
  const startBoth = async () => {
    const stopBackend = await start("backend", "Zorro is at", { ZORRO_HOME: home });
    const stopApp = await start("app", "listening", {
      ZORRO_APP_PORT: String(front),
      ZORRO_BACKEND_PORT: String(port),
    });
    return async () => {
      await stopApp();
      await stopBackend();
    };
  };
  const app = `http://127.0.0.1:${front}`;
  const goals = async () => {
    const { goals } = (await (await fetch(`${app}/goals`)).json()) as { goals: { title: string }[] };
    return goals.map(({ title }) => title);
  };

  symlinkSync(copies[0]!, current, "dir");
  const stop = await startBoth();
  assert.deepEqual(await (await fetch(`${app}/health`)).json(), { ok: true });
  assert.match(await (await fetch(app)).text(), /<nav id="pages"/);
  // The backend of the unit has no web client of its own.
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  const { process: running } = (await (await fetch(`${app}/status/data`)).json()) as {
    process: { mode: string };
  };
  assert.equal(running.mode, "backend");

  const checks = examine(current, home, {
    HOME: root,
    ZORRO_APP_PORT: String(front),
    ZORRO_BACKEND_PORT: String(port),
  });
  const expected = {
    packages: "ok",
    home: "ok",
    config: "ok",
    ports: "ok",
    gateway: "ok",
    backend: "ok",
    app: "ok",
    memory: "skip",
    composio: "skip",
  };
  for (const [id, state] of Object.entries(expected)) assert.equal(checks[id], state, id);

  // Nothing reaches an account or an app of the owner before they turn it on.
  const look = async (path: string) => (await fetch(`${app}${path}`)).json();
  const { channels } = (await look("/api/channels")) as { channels: { name: string; enabled: boolean }[] };
  assert.equal(channels.length, 3);
  for (const { name, enabled } of channels) assert.equal(enabled, false, name);
  assert.deepEqual(((await look("/actions")) as { capabilities: unknown[] }).capabilities, []);
  assert.deepEqual(await look("/triggers"), { enabled: false, sources: [] });
  assert.equal(((await look("/computer/state")) as { enabled: boolean }).enabled, false);

  const saved = await fetch(`${app}/goals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Learn to sail" }),
  });
  assert.equal(saved.status, 200);
  await stop();

  rmSync(current);
  symlinkSync(copies[1]!, current, "dir");
  const stopAgain = await startBoth();
  assert.deepEqual(await goals(), ["Learn to sail"]);
  await stopAgain();

  assert.equal(readFileSync(join(home, "config.yaml"), "utf8"), config);
  assert.ok(!existsSync(join(root, ".zorro")));
  // Running wrote nothing into either copy.
  for (const copy of copies) await verifyRelease(copy);
});
