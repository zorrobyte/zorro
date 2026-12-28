import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createEmbeddings } from "../plugins/memory/embeddings.ts";

const SCRIPT = fileURLToPath(new URL("../plugins/memory/encode.py", import.meta.url));
const REVISION = "0123456789abcdef0123456789abcdef01234567";

/** One start of the stand-in for Python or for uvx. */
type Start = { who: "python" | "uvx"; pid: number; cwd: string; args: string[]; env: Record<string, string> };
/** `packages` and `model` fail as encode.py does. `silent` never gets ready. */
type Mode = "serve" | "packages" | "model" | "silent";

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await sleep(25);
  }
  assert.fail(`Timed out: ${what}`);
}

function setEnv(t: TestContext, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
}

function writeModel(folder: string, config: Record<string, unknown> = {}) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "config.json"),
    JSON.stringify({ model_type: "bert", hidden_size: 384, ...config }),
  );
  for (const name of ["tokenizer.json", "model.safetensors"]) writeFileSync(join(folder, name), "{}");
  return folder;
}

/**
 * A home with the model in its Hugging Face cache, and stand-ins for Python and uvx. The vector of a text starts with
 * the length of the text and the process id of the stand-in. Some texts make it misbehave.
 */
function workspace(t: TestContext, mode: Mode = "serve") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zorro-embeddings-")));
  const bin = join(root, "bin");
  const cache = join(root, "huggingface");
  const repository = join(cache, "hub", "models--BAAI--bge-small-en-v1.5");
  const model = writeModel(join(repository, "snapshots", REVISION));
  mkdirSync(join(repository, "refs"));
  writeFileSync(join(repository, "refs", "main"), REVISION);
  mkdirSync(bin);

  const starts = join(root, "starts.jsonl");
  const requests = join(root, "requests.jsonl");
  const program = (name: string, who: Start["who"], body: string) => {
    const path = join(bin, name);
    writeFileSync(
      path,
      `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { pid, env } = process;
appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ who: "${who}", pid, cwd: process.cwd(), args: process.argv.slice(2), env }) + "\\n");
${body}`,
      { mode: 0o755 },
    );
    return path;
  };
  const python = program(
    "python-stand-in",
    "python",
    `const mode = ${JSON.stringify(mode)};
const say = (answer) => process.stdout.write(JSON.stringify(answer) + "\\n");
const vector = (text) => [text.length, pid, ...Array(382).fill(0)];
if (mode === "silent") setInterval(() => {}, 1000);
else if (mode !== "serve") {
  say({ error: mode });
  process.exitCode = 1;
} else {
  say({ ready: 384 });
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    appendFileSync(${JSON.stringify(requests)}, line + "\\n");
    const { id, texts } = JSON.parse(line);
    const vectors = texts.map(vector);
    switch (texts[0]) {
      case "hang": return;
      case "crash": return process.exit(3);
      case "error": return say({ id, error: "encode" });
      case "stale": return say({ id: id - 1, vectors });
      case "fewer": return say({ id, vectors: vectors.slice(1) });
      case "short": return say({ id, vectors: vectors.map((row) => row.slice(1)) });
      case "null": return say({ id, vectors: vectors.map((row) => [null, ...row.slice(1)]) });
      case "text": return process.stdout.write("a secret text\\n");
      case "twice": return process.stdout.write((JSON.stringify({ id, vectors }) + "\\n").repeat(2));
      case "flood": return process.stdout.write("1".repeat(3 * 1024 * 1024));
      default: return say({ id, vectors });
    }
  });
}
`,
  );
  const lines = <T>(path: string): T[] =>
    existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as T)
      : [];
  const log: string[] = [];
  const made: { close(): Promise<void> }[] = [];
  t.after(async () => {
    for (const embeddings of made) await embeddings.close();
    for (const { pid } of lines<Start>(starts)) if (alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });
  setEnv(t, { HF_HOME: cache, HF_HUB_CACHE: "", PATH: bin, COMPOSIO_API_KEY: "connector-key" });
  const raw = (options: Record<string, unknown>) => {
    const embeddings = createEmbeddings(options, (message) => log.push(message));
    made.push(embeddings);
    return embeddings;
  };
  return {
    root,
    model,
    repository,
    python,
    log,
    starts: () => lines<Start>(starts),
    requests: () => lines<{ id: number; texts: string[] }>(requests),
    addUvx: () =>
      program(
        "uvx",
        "uvx",
        `const args = process.argv.slice(process.argv.indexOf("python") + 1);
require("node:child_process").spawn(${JSON.stringify(python)}, args, { stdio: "inherit" }).on("exit", (code) => process.exit(code ?? 1));
`,
      ),
    /** With `python` and `enabled` unless other settings say otherwise. */
    make: (settings: Record<string, unknown> = {}) =>
      raw({ embeddings: { enabled: true, python, ...settings } }),
    raw,
  };
}

test("embeddings are off, without a word or a process, until they are turned on", async (t) => {
  const { raw, addUvx, python, starts, log } = workspace(t);
  addUvx();
  const others = [undefined, false, null, "true", 1, [], {}, { python }, { enabled: "true", python }];
  for (const embeddings of others) {
    const made = raw({ embeddings });
    assert.equal(made.embed, undefined);
    await made.close();
  }
  assert.equal(raw({}).embed, undefined);
  assert.deepEqual(log, []);
  assert.deepEqual(starts(), []);
});

test("one offline process, without Zorro's keys, serves all calls in order", async (t) => {
  const { make, model, starts, requests, log } = workspace(t);
  const { embed, close } = make();
  assert.deepEqual(starts(), [], "nothing runs before the first call");

  const [first, second, none] = await Promise.all([embed!(["a", "four"]), embed!(["seven c"]), embed!([])]);
  const [start] = starts();
  assert.deepEqual(
    [...first, ...second].map(([length, pid]) => [length, pid]),
    [
      [1, start!.pid],
      [4, start!.pid],
      [7, start!.pid],
    ],
  );
  assert.ok([...first, ...second].every((vector) => vector.length === 384));
  assert.deepEqual(none, []);
  assert.equal(starts().length, 1);
  assert.deepEqual(
    requests().map(({ texts }) => texts),
    [["a", "four"], ["seven c"]],
  );

  assert.deepEqual(start!.args, ["-I", "-B", SCRIPT, model]);
  assert.equal(start!.cwd, "/");
  assert.equal(start!.env.COMPOSIO_API_KEY, undefined);
  assert.equal(start!.env.HF_HUB_OFFLINE, "1");
  assert.equal(start!.env.TRANSFORMERS_OFFLINE, "1");
  assert.equal(start!.env.CUDA_VISIBLE_DEVICES, "");

  await close();
  assert.equal(alive(start!.pid), false);
  await assert.rejects(embed!(["a"]), /closed/);
  assert.equal(starts().length, 1);
  assert.deepEqual(log, []);
});

test("long lists go in batches, and long texts are cut without breaking a character", async (t) => {
  const { make, requests } = workspace(t);
  const { embed } = make();
  const texts = Array.from({ length: 70 }, (_, index) => "x".repeat(index + 1));
  const vectors = await embed!(texts);
  assert.deepEqual(
    vectors.map(([length]) => length),
    texts.map((text) => text.length),
  );
  assert.deepEqual(
    requests().map((request) => request.texts.length),
    [32, 32, 6],
  );

  await embed!([`${"x".repeat(7_999)}😀 and more`]);
  assert.equal(requests().at(-1)!.texts[0], `${"x".repeat(7_999)}\uFFFD`);
});

test("calls that are too large, too many or not texts are refused before anything is sent", async (t) => {
  const { make, starts } = workspace(t, "silent");
  const { embed, close } = make();
  await assert.rejects(embed!(["a", 1] as unknown as string[]), TypeError);
  await assert.rejects(embed!("a" as unknown as string[]), TypeError);
  await assert.rejects(embed!(Array(2_049).fill("a")), RangeError);
  assert.deepEqual(starts(), []);

  const waiting = Array.from({ length: 64 }, () => assert.rejects(embed!(["a"]), /closed/));
  await assert.rejects(embed!(["a"]), /busy/);
  await close();
  await Promise.all(waiting);
});

test("closing cancels the running and the waiting calls and ends the process", async (t) => {
  const { make, starts, requests, log } = workspace(t);
  const { embed, close } = make();
  const calls = [embed!(["hang"]), embed!(["next"])].map((call) => assert.rejects(call, /closed/));
  await until(() => requests().length === 1, "the first request");
  await close();
  await Promise.all(calls);
  assert.equal(requests().length, 1);
  assert.equal(starts().length, 1);
  assert.equal(alive(starts()[0]!.pid), false);
  assert.deepEqual(log, []);
  await close();
});

test("a call that takes too long ends the process, and the next call gets a new one", async (t) => {
  const { make, starts, log } = workspace(t);
  const { embed } = make({ answerSeconds: 1 });
  await assert.rejects(embed!(["hang"]), /did not answer in time/);
  assert.equal(alive(starts()[0]!.pid), false);
  const [vector] = await embed!(["after"]);
  assert.deepEqual(vector!.slice(0, 2), [5, starts()[1]!.pid]);
  assert.deepEqual(log, ["Local embeddings did not answer in time"]);
});

test("a wrong answer is never passed on or quoted", async (t) => {
  for (const [text, reason] of Object.entries({
    error: "could not encode a request",
    stale: "could not encode a request",
    fewer: "could not encode a request",
    short: "could not encode a request",
    null: "could not encode a request",
    text: "gave an unexpected answer",
    twice: "gave an unexpected answer",
    flood: "gave an unexpected answer",
    crash: "stopped (3)",
  }))
    await t.test(text, async (t) => {
      const { make, starts, log } = workspace(t);
      const { embed } = make();
      await assert.rejects(embed!([text, "b"]), { message: `Local embeddings ${reason}` });
      assert.deepEqual(log, [`Local embeddings ${reason}`]);
      assert.equal(alive(starts()[0]!.pid), false);
      assert.equal((await embed!(["fine"]))[0]![0], 4);
    });
});

test("after three failures in a row embeddings stay off, and a success starts the count again", async (t) => {
  const { make, starts, log } = workspace(t);
  const { embed } = make();
  const fail = () => assert.rejects(embed!(["crash"]), /stopped \(3\)/);
  await fail();
  await fail();
  await embed!(["fine"]);
  await fail();
  await fail();
  await fail();
  const count = starts().length;
  await assert.rejects(embed!(["fine"]), /off after a failure/);
  assert.equal(starts().length, count);
  assert.equal(log.length, 5);
  assert.match(log.at(-1)!, /stay off until Zorro starts again/);
});

test("missing packages and a model that does not load are not tried twice", async (t) => {
  for (const [mode, reason] of [
    ["packages", /need the Python packages torch and transformers/],
    ["model", /could not load the model/],
  ] as const)
    await t.test(mode, async (t) => {
      const { make, starts, log } = workspace(t, mode);
      const { embed } = make();
      await assert.rejects(embed!(["a"]), reason);
      await assert.rejects(embed!(["a"]), /off after a failure/);
      assert.equal(starts().length, 1);
      assert.equal(log.length, 1);
      assert.match(log[0]!, reason);
    });
});

test("a process that never gets ready is ended", async (t) => {
  const { make, starts } = workspace(t, "silent");
  const { embed } = make({ startSeconds: 1 });
  await assert.rejects(embed!(["a"]), /did not answer in time/);
  assert.ok(starts().every(({ pid }) => !alive(pid)));
});

test("an idle process is ended, and the next call starts another", async (t) => {
  const { make, starts, log } = workspace(t);
  const { embed } = make({ idleSeconds: 0.05 });
  await embed!(["a"]);
  await until(() => !alive(starts()[0]!.pid), "the idle process to end");
  assert.equal((await embed!(["bc"]))[0]![0], 2);
  assert.equal(starts().length, 2);
  assert.deepEqual(log, []);
});

test("without a Python, uvx is used offline and ended together with what it started", async (t) => {
  const { raw, addUvx, model, starts } = workspace(t);
  addUvx();
  const { embed, close } = raw({ embeddings: true });
  assert.equal((await embed!(["abc"]))[0]![0], 3);
  const uvx = starts().find(({ who }) => who === "uvx")!;
  const python = starts().find(({ who }) => who === "python")!;
  assert.deepEqual(uvx.args, [
    "--offline",
    "--no-config",
    "--with",
    "sentence-transformers",
    "python",
    "-I",
    "-B",
    SCRIPT,
    model,
  ]);
  assert.equal(uvx.env.UV_OFFLINE, "1");
  assert.equal(uvx.env.UV_PYTHON_DOWNLOADS, "never");
  await close();
  await until(() => !alive(uvx.pid) && !alive(python.pid), "both processes to end");
});

test("a missing program or model is logged once and leaves embeddings off", async (t) => {
  const { raw, make, root, python, repository, starts, log } = workspace(t);
  const refused = (made: { embed?: unknown }, reason: RegExp) => {
    assert.equal(made.embed, undefined);
    assert.equal(log.length, 1);
    assert.match(log[0]!, reason);
    assert.ok(!log[0]!.includes(root), "a log line names no path");
    log.length = 0;
  };
  refused(raw({ embeddings: true }), /or uvx/);
  // A Python that was asked for by name is not replaced by another.
  refused(make({ python: "python3" }), /absolute path of a Python/);
  refused(make({ python: join(root, "missing") }), /absolute path of a Python/);
  refused(make({ python: root }), /absolute path of a Python/);
  chmodSync(python, 0o757);
  refused(make(), /absolute path of a Python/);
  chmodSync(python, 0o755);

  for (const value of [0, -1, 3_601, Number.NaN, "5"])
    refused(make({ answerSeconds: value }), /number of seconds/);

  refused(make({ model: "relative" }), /absolute path as `model`/);
  refused(make({ model: writeModel(join(root, "large"), { hidden_size: 1024 }) }), /complete copy/);
  refused(make({ model: writeModel(join(root, "other"), { model_type: "custom" }) }), /complete copy/);
  const pickled = writeModel(join(root, "pickled"));
  rmSync(join(pickled, "model.safetensors"));
  writeFileSync(join(pickled, "pytorch_model.bin"), "");
  refused(make({ model: pickled }), /complete copy/);

  writeFileSync(join(repository, "refs", "main"), "../../elsewhere");
  refused(make(), /Hugging Face cache/);
  rmSync(repository, { recursive: true });
  refused(make(), /Hugging Face cache/);
  assert.deepEqual(starts(), []);

  // A folder named in the settings needs no cache.
  const { embed } = make({ model: writeModel(join(root, "copy")) });
  assert.equal((await embed!(["ab"]))[0]![0], 2);
});

/** Small stand-ins for the parts of torch and transformers that encode.py uses. */
const TORCH = `import contextlib
from types import SimpleNamespace

class Rows:
    def __init__(self, rows):
        self.rows = rows
    def __getitem__(self, key):
        assert key == (slice(None), 0)
        return Rows([tokens[0] for tokens in self.rows])
    def tolist(self):
        return self.rows

def set_num_threads(count):
    assert 1 <= count <= 4

def inference_mode():
    return contextlib.nullcontext()

def normalize(rows, p, dim):
    assert (p, dim) == (2, 1)
    return Rows([[value / sum(x * x for x in row) ** 0.5 for value in row] for row in rows.rows])

nn = SimpleNamespace(functional=SimpleNamespace(normalize=normalize))
`;
const TRANSFORMERS = `import json, os, socket
from types import SimpleNamespace
from torch import Rows

print("a library that prints")

class AutoTokenizer:
    @staticmethod
    def from_pretrained(folder, **options):
        assert options == {"local_files_only": True, "trust_remote_code": False}
        def tokenizer(texts, **options):
            assert options["truncation"] and options["max_length"] == 512
            if "network" in texts:
                try:
                    socket.create_connection(("127.0.0.1", 9), 1)
                except OSError as error:
                    if str(error) == "The network is off":
                        raise
            return {"texts": texts}
        return tokenizer

class BertModel:
    @staticmethod
    def from_pretrained(folder, **options):
        assert options["local_files_only"] and options["use_safetensors"]
        assert os.environ["HF_HUB_OFFLINE"] == "1"
        with open(os.path.join(folder, "config.json")) as file:
            model = BertModel()
            model.config = SimpleNamespace(hidden_size=json.load(file)["hidden_size"])
            return model
    def eval(self):
        pass
    def __call__(self, texts):
        first, second = [3.0, 4.0] + [0.0] * 382, [9.0] * 384
        return SimpleNamespace(last_hidden_state=Rows([[first, second] for _ in texts]))
`;

test("encode.py keeps to its protocol, takes the first token and has no network", (t) => {
  if (spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status !== 0)
    return t.skip("needs python3");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zorro-encode-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stubs = join(root, "stubs");
  const broken = join(root, "broken");
  for (const folder of [stubs, broken]) mkdirSync(folder);
  writeFileSync(join(stubs, "torch.py"), TORCH);
  writeFileSync(join(stubs, "transformers.py"), TRANSFORMERS);
  writeFileSync(join(broken, "torch.py"), "raise ImportError('not here')\n");

  const harness =
    "import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name='__main__')";
  const run = (packages: string, model: string, ...requests: unknown[]) => {
    const { status, stdout } = spawnSync("python3", ["-I", "-B", "-c", harness, packages, SCRIPT, model], {
      input: requests.map((request) => `${JSON.stringify(request)}\n`).join(""),
      encoding: "utf8",
      timeout: 30_000,
    });
    const answers = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { status, answers };
  };

  const model = writeModel(join(root, "model"));
  const vector = [0.6, 0.8, ...Array(382).fill(0)];
  assert.deepEqual(
    run(stubs, model, { id: 1, texts: ["a", "é"] }, { id: 2, texts: ["network"] }, { id: 3, texts: ["b"] }),
    {
      status: 0,
      answers: [
        { ready: 384 },
        { id: 1, vectors: [vector, vector] },
        { id: 2, error: "encode" },
        { id: 3, vectors: [vector] },
      ],
    },
  );
  const large = writeModel(join(root, "large"), { hidden_size: 1024 });
  assert.deepEqual(run(stubs, large), { status: 1, answers: [{ error: "model" }] });
  assert.deepEqual(run(broken, model), { status: 1, answers: [{ error: "packages" }] });
});
