# pi-compact-at

Compaction triggers for [pi](https://github.com/earendil-works/pi-mono) that work as a
percentage of the context window, per model.

## Why

Pi compacts when `contextTokens > contextWindow - compaction.reserveTokens`. That
`reserveTokens` is one global number measured down from the ceiling, so it can't mean the
same thing to models with different window sizes. Set it to 700k so a 1M model compacts at
300k, and a 200k model goes negative — it then compacts after *every turn*. Set it small
enough to be safe there, and the 1M model never compacts at all.

Percentages don't have that problem.

## Install

```sh
pi install npm:pi-compact-at
```

## Usage

```text
/compact-at                Status for the current model
/compact-at 30             Set the current model
/compact-at haiku 60       Set another model, without switching to it
/compact-at default 35     Set the fallback
/compact-at resume on|off  Restart an interrupted run after compacting
/compact-at clear [all]    Drop an override (or all of them)
/compact-at list           Show everything
```

Model names are fuzzy — `haiku` and `Gemini` are enough. Ambiguous names are refused with a
list rather than guessed. `<TAB>` completes.

## Config

Written for you at `~/.pi/agent/compact-at.json`:

```json
{
  "default": 35,
  "models": { "anthropic/claude-haiku-4-5": 60 },
  "resume": true
}
```

A per-model entry beats `PI_COMPACT_AT_PERCENT`, which beats `default`, which beats the
built-in 35%.

## Resuming after a compaction

Pi's own threshold compaction runs *after* the agent loop finishes, so there is never a
live run for it to disturb. This extension checks at the end of every turn, which is inside
the loop — and `ctx.compact()` aborts the current run before it summarizes. Neither manual
nor threshold compaction auto-continues, so without help the agent falls silent halfway
through a task and you have to type "continue".

So when the compacted turn was mid-loop — the model stopped to call tools and those tools
ran — a short continuation message is injected once the summary lands, and the loop picks
up from the summary plus the kept recent messages. Turns that were ending anyway are left
alone.

Turn it off with `/compact-at resume off` (or `"resume": false`) to get the stock
behaviour back.

## One surprise worth knowing

Your target may get raised, and `/compact-at` will say so when it happens.

Compaction always leaves `keepRecentTokens` behind (pi's setting, default 20k). That's a
fixed number, so on a small window it's a big *percentage* — 60k is 6% of a 1M window but
30% of a 200k one. If the landing point sits just under your trigger, you compact again
almost immediately. So the target is nudged up to stay 15 points clear of wherever
compaction actually lands.

Setting a per-model target above that floor avoids the nudge entirely.

Pi's own trigger stays active underneath as a backstop, so nothing here can leave you
worse off than stock.

## Development

```sh
npm install        # types only; pi supplies them at runtime
npx tsc --noEmit
```

MIT
