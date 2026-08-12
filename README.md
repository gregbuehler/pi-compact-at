# pi-compact-at

Per-model, percent-of-context-window compaction triggers for the [Pi coding agent](https://github.com/earendil-works/pi-mono).

## Why

Pi's native auto-compaction fires when:

```text
contextTokens > contextWindow - compaction.reserveTokens
```

`reserveTokens` is a **single global number** expressed as *distance from the ceiling*. That
cannot express "compact at 30%" across models whose context windows differ by 5x.

Concretely, with a 1M-window model and a 200k-window model in the same rotation:

| goal | `reserveTokens` | 1,000,000 window | 200,000 window |
|---|---|---|---|
| compact opus at 300k | `700000` | triggers at 300,000 ✅ | `200000 - 700000` is **negative** → `shouldCompact()` is always true → summarizes **every turn** ❌ |
| keep small models safe | `60000` | triggers at 940,000 (never) ❌ | triggers at 140,000 ✅ |

There is no value that satisfies both. This extension triggers on **percent of the active
model's window** instead, with optional per-model overrides, which is correct per model by
construction.

Pi's native trigger stays configured as a backstop; this fires first.

## Install

```sh
pi install npm:pi-compact-at
```

Or from a local checkout:

```sh
pi install /path/to/pi-compact-at
```

## Usage

```text
/compact-at                      Status for the active model
/compact-at 30                   Set the target for the ACTIVE model
/compact-at haiku 60             Set a named model without switching to it
/compact-at default 35           Set the fallback for models without an override
/compact-at clear                Remove the active model's override
/compact-at clear haiku          Remove a named model's override
/compact-at clear all            Remove every override (keeps the default)
/compact-at list                 Show the default and all overrides
```

`/compact-at <TAB>` completes keywords and any model you already have an override for.

### Model references

You do not need the canonical key. References resolve against the session-scoped models
first (what `/model` cycles through), then the wider available catalogue:

1. exact `provider/id` — `anthropic/claude-haiku-4-5`
2. exact bare id — `claude-haiku-4-5` (rejected if the id exists on multiple providers)
3. unique case-insensitive substring of the id, key, or display name — `haiku`, `Gemini`

**Ambiguous references are rejected with the candidate list, never guessed.** A reference
containing `/` that matches nothing is accepted verbatim, so you can pre-configure a model
that is not installed yet.

Reserved words that cannot be used as model references: `default`, `clear`, `list`, `all`.

## Configuration

`~/.pi/agent/compact-at.json`, written by the slash command:

```json
{
  "default": 35,
  "models": {
    "anthropic/claude-haiku-4-5": 60,
    "bifrost-openai/gpt-5.5": 50
  }
}
```

Precedence: **per-model override** > `PI_COMPACT_AT_PERCENT` > file `default` > built-in 35%.

A missing or malformed config falls back to defaults rather than failing to load.

### The gap guard

`compaction.keepRecentTokens` is an absolute token count, so as a share of the window it
grows as the window shrinks — 60k is 6% of a 1M window but 30% of a 200k one. Without a
floor, a small-window model compacts to just under its own trigger and re-crosses it within
a couple of turns.

The effective target is therefore raised when needed to keep a **15pp gap** above the
landing point. `/compact-at` reports when this happens:

| model | window | configured | effective | triggers at | gap |
|---|---|---|---|---|---|
| claude-opus-5 | 1,000,000 | 35% | 35% | 350,000 | 29.0pp |
| claude-haiku-4-5 | 200,000 | 35% | **45%** | 90,000 | 15.0pp |

Setting an explicit per-model target above the floor avoids the raise entirely.

### Other guards

- **Absolute floor** — never compacts below 25,000 tokens, whatever the percentage says.
- **Cooldown** — minimum 3 turns between automatic compactions.
- **In-flight flag** — will not stack compactions.
- **`session_compact`** — manual `/compact`, the native threshold backstop, and overflow
  recovery all reset the cooldown.
- **`model_select`** — clears the cooldown, because turns counted against a previous
  window say nothing about a new one.

## How it works

Only documented extension API:

| API | Use |
|---|---|
| `ctx.getContextUsage()` | `{ tokens, contextWindow, percent }` for the active model |
| `ctx.model` | `provider` / `id` for the per-model key |
| `ctx.scopedModels`, `ctx.modelRegistry.getAvailable()` | model-reference resolution |
| `ctx.compact()` | trigger compaction |
| `turn_end`, `session_compact`, `model_select` | evaluation and cooldown state |
| `getArgumentCompletions` | tab completion |

`tokens` is `null` immediately after a compaction, before the next LLM response; that case
is skipped rather than treated as zero.

## Recommended companion setting

This extension controls *when* compaction fires. How much is retained is still pi's global
`compaction.keepRecentTokens`. The default 20,000 is low if compaction is your regular
rhythm — raising it preserves more working state and gives richer summaries, since the
summary budget is `min(0.8 × reserveTokens, model.maxTokens)`:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 60000,
    "keepRecentTokens": 60000
  }
}
```

Keep `reserveTokens` safe for your *smallest* window — it remains the native backstop.

## Development

The extension is types-only against pi — no runtime dependency. To typecheck a fresh
clone you need the dev/peer types installed:

```sh
npm install
npx tsc --noEmit
```

Without `node_modules`, an editor will report unresolved `node:*` and
`@earendil-works/pi-coding-agent` imports. That is expected; pi supplies both at load time.

`package-lock.json` is intentionally not committed. The only non-dev dependency is a
`"*"` peer on pi itself, and pinning it would make every consumer download a specific pi
version they do not need.

## License

MIT
