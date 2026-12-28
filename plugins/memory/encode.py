"""Turns texts into vectors with a local copy of BAAI/bge-small-en-v1.5. Started by embeddings.ts.

Usage: python -I -B encode.py MODEL_FOLDER

Each line is one JSON object. The first answer is {"ready": 384}, or {"error": "packages" | "model"} before it exits.
After that, {"id": 1, "texts": ["..."]} gets {"id": 1, "vectors": [[...]]} or {"id": 1, "error": "encode"}. It ends
with its standard input.
"""

import json
import os
import sys

DIMENSIONS = 384
MAX_TOKENS = 512
MAX_REQUEST = 2 * 1024 * 1024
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


def load(folder):
    """Returns a function that encodes texts. No class is taken from the model's folder, so no code in it can run."""
    import torch
    from transformers import AutoTokenizer, BertModel

    torch.set_num_threads(min(4, os.cpu_count() or 1))

    def encoder():
        tokenizer = AutoTokenizer.from_pretrained(folder, local_files_only=True, trust_remote_code=False)
        model = BertModel.from_pretrained(
            folder, local_files_only=True, use_safetensors=True, add_pooling_layer=False
        )
        if model.config.hidden_size != DIMENSIONS:
            raise ValueError("Not the expected model")
        model.eval()

        def encode(texts):
            tokens = tokenizer(
                texts, padding=True, truncation=True, max_length=MAX_TOKENS, return_tensors="pt"
            )
            with torch.inference_mode():
                # This model puts the meaning of a text into its first token.
                first = model(**tokens).last_hidden_state[:, 0]
                rows = torch.nn.functional.normalize(first, p=2, dim=1).tolist()
            return [[round(value, 6) for value in row] for row in rows]

        return encode

    return encoder


def main():
    # The answers get the standard output to themselves. Whatever a library prints goes to the standard error.
    answers = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)

    def answer(message):
        answers.write(json.dumps(message, allow_nan=False) + "\n")
        answers.flush()

    os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"
    sys.addaudithook(refuse_network)
    try:
        encoder = load(sys.argv[1])
    except Exception:
        answer({"error": "packages"})
        return 1
    try:
        encode = encoder()
    except Exception:
        answer({"error": "model"})
        return 1
    answer({"ready": DIMENSIONS})

    while line := sys.stdin.buffer.readline(MAX_REQUEST + 1):
        if len(line) > MAX_REQUEST:
            return 1
        request = json.loads(line)
        try:
            message = {"id": request["id"], "vectors": encode(request["texts"])}
        except Exception:
            message = {"id": request["id"], "error": "encode"}
        answer(message)
    return 0


if __name__ == "__main__":
    sys.exit(main())
