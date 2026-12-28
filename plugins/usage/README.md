# Usage

What the models used, by period, model and chat. The plugin only reads Pi's records and stores nothing.

| Route | Answer |
| --- | --- |
| `GET /usage` | Totals for today, the last 7 and 30 days, and all time |
| `GET /usage/data` | The same by model, the chats and specialists behind the last 30 days, and the state of the model in use |

`GET /tasks/usage` of the schedule plugin gets its numbers from the same reader, `read.ts`, so its day, tokens and cost are those of `today` here. It reads no further back than today.

- The periods come from the transcripts and use your timezone. They overlap, so do not add them up.
- An answer counts once and in the chat it was written in, also after a long chat is summarised or forked.
- `allTime` is Pi's running total. It is never added to the periods. It also has use that is no message, such as making the summary of a long chat, which no period or daily limit includes.
- Models that a tool asked are one row, `tools`, as Pi does not record which they were.
- `cost` is in US dollars. `null` means unknown, `0` means free. While `unpricedTokens` is above 0, `cost` is too low. `/tasks/usage` gives `0` for unknown, so look at `unpricedTokens` there.
- `complete: false` means that there was more than one request reads, so the periods can be too low. A request reads the main chat, the 200 newest conversations and the specialists of the period, and about 10,000 entries of each.
- Intelligence reviews ask the model outside Pi's records, so their use is not included.
- Nothing here contacts the model server. Use `/status` for that.

## Prices and other model settings

All are optional, in `config.yaml`:

```yaml
providers:
  local:
    baseUrl: http://127.0.0.1:8000/v1
    key: ZORRO_MODEL_KEY
    models:
      - id: your-model-id
        context: 131072
        images: false
        reasoning: true
        thinkingLevels: [off, low]    # of off, low, high, xhigh
        maxOutput: 8192               # default: 32768, or the context if that is less
        cost: { input: 0.5, output: 1.5, cacheRead: 0.05 }
        tags: [local]
```

Prices are per million tokens. Without `cacheRead` or `cacheWrite`, cached tokens cost the same as `input`. Pi records the cost with each answer, so a new price does not change earlier answers: those keep their cost, or stay unpriced.

Two things cannot be told from what Pi records:

- Pi records an unknown price as a cost of 0. So once a model is set to be free, its earlier unpriced answers count as free too.
- `allTime` has one sum per model. When a model got its price later, that sum holds a cost, and its earlier tokens no longer show as unpriced. The periods do show them.
