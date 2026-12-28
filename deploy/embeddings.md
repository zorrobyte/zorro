# Local embeddings for memory search

Zorro finds facts in its [memory](../plugins/memory/README.md) by their words. With embeddings it can also find those that say the same thing in other words. This is optional and off by default. Without it, memory works as usual.

The model is `BAAI/bge-small-en-v1.5`. It runs on the CPU of this computer, in a Python process that the backend starts when it is first needed. The process sends your facts nowhere.

Zorro never downloads the model or installs packages. You do both once, below. This needs the network, some hundred megabytes for the packages and about 130 MB for the model.

## Set it up

1. Make a Python environment of its own, with Python 3.10 or newer:

   ```sh
   python3 -m venv ~/.zorro-embeddings
   ~/.zorro-embeddings/bin/pip install torch transformers
   ```

   On Linux, run `~/.zorro-embeddings/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu` first, or you get the much larger build for graphics cards. An environment that already has `sentence-transformers` works too.

2. Download the model into the Hugging Face cache:

   ```sh
   ~/.zorro-embeddings/bin/python -c 'from huggingface_hub import snapshot_download; print(snapshot_download("BAAI/bge-small-en-v1.5", allow_patterns=["*.json", "*.txt", "model.safetensors"]))'
   ```

   It prints the folder of the model.

3. Turn it on in `~/.zorro/config.yaml`, with the full path. `~` does not work here:

   ```yaml
   plugins:
     memory:
       embeddings:
         enabled: true
         python: /Users/you/.zorro-embeddings/bin/python
   ```

4. Restart the backend.

If Zorro runs as another user or as a service, the cache of that user counts. Set `model` to the folder from step 2 to be independent of it, and make sure that user can read both folders.

## Settings

All of them go under `plugins.memory.embeddings`.

| Setting | Meaning | Default |
| --- | --- | --- |
| `enabled` | Has to be `true` | off |
| `python` | Full path of a Python with `torch` and `transformers` | uvx, see below |
| `model` | Full path of a folder with the model | the Hugging Face cache |
| `startSeconds` | How long loading may take | 90 |
| `answerSeconds` | How long 32 texts may take | 30 |
| `idleSeconds` | When an unused process is ended to free its memory | 600 |

The times can be up to 3,600 seconds. `embeddings: true` is short for `enabled: true` and nothing else.

The cache is looked for in `HF_HUB_CACHE`, then `HF_HOME`, then `XDG_CACHE_HOME`, then `~/.cache/huggingface`.

### Without `python`

Zorro then looks for `uvx` on its `PATH` and runs it with `--offline` and `sentence-transformers`. This works only if uv has all the packages and a Python in its cache already, and it can stop working when you clean that cache. uv may put an environment together from the cached packages, but it downloads nothing. Prefer `python`. Nothing else in memory needs uv.

## Check it

Run the encoder by hand, in the project folder:

```sh
echo '{"id": 1, "texts": ["hello"]}' | ~/.zorro-embeddings/bin/python -I -B plugins/memory/encode.py /path/to/the/model/folder
```

It prints `{"ready": 384}` and then a line with 384 numbers.

In Zorro, `mode` at `/memory/status` is `hybrid` when the settings, the program and the model's files were found at the start. It stays `hybrid` if the process fails later, so look for these lines in the backend's log too:

| After "Local embeddings" | What to do |
| --- | --- |
| need `python` in the settings, or uvx | Set `python` |
| need the absolute path of a Python program | The path is wrong, starts with `~`, or anybody may change the file |
| need an absolute path as `model` | Write the full path |
| need a number of seconds | Correct the setting it names |
| need BAAI/bge-small-en-v1.5 in the Hugging Face cache | Do step 2 as the user that runs Zorro, or set `model` |
| need a complete copy | `config.json`, `tokenizer.json` or `model.safetensors` is missing, or it is another model |
| need the Python packages | Do step 1 with the Python in the settings |
| could not load the model | The files are damaged, or the packages are too old. Run the check above |
| could not start | The program could not be run. Run the check above |
| stopped (1) | With uvx, a package is probably not in its cache. Set `python` |
| did not answer in time | The computer is slow or busy. Raise `startSeconds` or `answerSeconds` |

After three failures in a row, or one that a new try cannot fix, embeddings stay off until you restart the backend. Memory search goes on by words.

To turn it off, remove `embeddings` or set `enabled: false`, and restart. You can then delete `~/.zorro-embeddings` and the model. Your facts are not affected.

## What the process can do

- It is told to stay offline, and Python code in it that opens a connection gets an error. This guards against accidents. It is not a sandbox: compiled code in the packages could get around it.
- It gets none of the keys in `secrets.env`.
- Only `safetensors` weights are read, and no code from the model's folder is run.
- It stores nothing. What it prints as errors is thrown away, because it can quote facts, so the log has only the reasons above.
- Facts that look like a secret are not given to it.

## Limits

- The model is made for English.
- It reads the first 512 tokens of a text, some 350 words. Zorro sends at most 8,000 characters of each.
- It takes a few hundred megabytes of memory while it runs.
- A search waits about four seconds for it, then goes by the words and the vectors there are. So the first searches after a start or a pause can miss facts in other words while the model loads. Raising `startSeconds` does not make a search wait longer.
- Vectors are kept in the backend's memory only and made again after each restart, for up to 512 facts per search. With many facts, it takes several searches until all are covered.
- The automated tests use stand-ins for Python, uvx and the packages. The real model needs the check above.
