"""Turns one recording into text with a local copy of whisper-large-v3-turbo for MLX. Started by local.ts.

Usage: python -I -B transcribe.py MODEL_FOLDER LANGUAGE < samples
       python -I -B transcribe.py --check

The samples are raw PCM16LE, mono, 16 kHz. LANGUAGE is a code such as "en", or "auto". The answer is one JSON object:
{"text": "...", "language": "en"} or {"error": "packages" | "model" | "language"}. --check loads no model and answers
{"ready": true} or {"error": "packages"}.
"""

import importlib.util
import json
import os
import sys

MAX_PCM = 120 * 16000 * 2
NETWORK = {
    "socket.bind",
    "socket.connect",
    "socket.getaddrinfo",
    "socket.gethostbyaddr",
    "socket.gethostbyname",
    "socket.sendmsg",
    "socket.sendto",
}


def refuse_network(event, _args):
    """The libraries are told to stay offline. This stops Python code that tries anyway."""
    if event in NETWORK:
        raise OSError("The network is off")


def check():
    found = all(importlib.util.find_spec(name) for name in ("mlx_whisper", "numpy"))
    return {"ready": True} if found else {"error": "packages"}


def transcribe(folder, language, pcm):
    try:
        import mlx_whisper
        import numpy
        from mlx_whisper.tokenizer import LANGUAGES
    except Exception:
        return {"error": "packages"}
    if language != "auto" and language not in LANGUAGES:
        return {"error": "language"}
    # mlx_whisper takes anything that is not a folder for a model to download.
    if not os.path.isdir(folder):
        return {"error": "model"}
    try:
        # Given samples instead of a file, mlx_whisper does not start ffmpeg.
        result = mlx_whisper.transcribe(
            numpy.frombuffer(pcm, dtype="<i2").astype("float32") / 32768,
            path_or_hf_repo=folder,
            language=None if language == "auto" else language,
            condition_on_previous_text=False,
        )
        return {"text": result["text"].strip(), "language": result["language"]}
    except Exception:
        return {"error": "model"}


def main():
    # The answer gets the standard output to itself. Whatever a library prints goes to the standard error.
    answers = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)
    os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"
    sys.addaudithook(refuse_network)

    if sys.argv[1:] == ["--check"]:
        answer = check()
    else:
        folder, language = sys.argv[1:]
        pcm = sys.stdin.buffer.read(MAX_PCM + 1)
        if not pcm or len(pcm) > MAX_PCM or len(pcm) % 2:
            return 1
        answer = transcribe(folder, language, pcm)
    answers.write(json.dumps(answer))
    answers.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
