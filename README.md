# omp-lemonade-provider

An [omp](https://github.com/can1357/oh-my-pi) extension that registers `lemonade`
chat providers and companion `lemonade-judge` / `lemonade-<name>-judge`
providers with capability-aware model discovery for
[Lemonade Server](https://github.com/lemonade-sdk/lemonade) (AMD's local LLM
runtime), simultaneously for a local server plus any number of servers on the
LAN.

## What it does

omp's built-in `openai-models-list` discovery reads only model IDs and context
limits — it ignores lemonade's `labels` array. This extension reads
`GET /v1/models` including `labels` and derives:

- `reasoning` label → thinking metadata (`low|medium|high` effort ladder,
  `defaultLevel: medium`); thinking `off` sends `reasoning_effort: "none"`
  (`compat.reasoningDisableMode: "none-effort"`), which lemonade
  (llama.cpp-backed) treats as a hard reasoning-off request
- `vision` label → image input
- `chat` label → chat roster filter (non-chat entries are excluded from chat
  pickers)
- `classification` + `systemone` labels → native `judge` models on companion
  `lemonade-judge` / `lemonade-<name>-judge` providers over
  `POST /v1/systemone` (`api: "nace-systemone"`), with vision derived from
  `vision`, a present `mmproj` checkpoint, or the FLM recipe (see
  [SystemOne decision models](#systemone-decision-models))
- `context_length` → the effective context window: the loaded `ctx_size`, else
  the configured one, else `max_context_window`, else 128000
- `max_output_tokens` / `max_completion_tokens` → output cap, when the server
  reports one; otherwise derived from the context window (see
  [Output cap](#output-cap))

Models that emit `reasoning_content` without the `reasoning` label (common on
custom fine-tunes — verified on 4 of 6 models on one instance) are tracked in a
machine-local file; see below.

## Install

Symlink the extension into omp's agent extensions directory:

```bash
ln -s "$(pwd)/lemonade-provider.ts" ~/.omp/agent/extensions/lemonade-provider.ts
```

omp follows the symlink and resolves the repo directory at runtime, so the
companion `extra-reasoning.local.json` lives beside the source here, not in
`~/.omp`.

## Configuration

The local server defaults to `http://localhost:13305`; override with an
environment variable (e.g. in `~/.bashrc`):

```bash
export LEMONADE_BASE_URL="http://localhost:13305"
```

Add LAN servers — 0 or more — as comma-separated `name=url` pairs:

```bash
export LEMONADE_LAN_SERVERS="office=http://192.168.1.37:13305,kitchen=192.168.1.50"
```

Each entry registers a chat provider: `lemonade` for the local server and
`lemonade-<name>` for each LAN entry, so chat models are selected as
`lemonade/<id>`, `lemonade-office/<id>`, … . SystemOne models instead use
companion judge providers: `lemonade-judge` locally and
`lemonade-<name>-judge` for LAN entries (for example,
`lemonade-office-judge/Clef-Flash-Vision`). Identically named models on
different servers never collide. Names must match `[a-z][a-z0-9_-]*` (they
become provider suffixes and `/lemonade-probe` selectors). A bare host gets
`http://` and the lemonade default port `13305`, so `kitchen=192.168.1.50`
works; a URL that names its own scheme keeps that scheme's default port
(`https://lemon.lan` stays on 443), so give an explicit `:port` to override.
Malformed or duplicate entries warn and are skipped. If a LAN name makes a
companion judge provider collide with another chat provider, that judge
provider is skipped with a warning; rename the LAN entry. Each provider's
discovery probes only its own server, so one down server degrades its own
roster, not the others'.

### API keys (optional)

Keyless servers — the default — need nothing. When the server process runs
with lemonade's `LEMONADE_API_KEY`, its regular endpoints (`/v1`, `/api`,
`/v0`) reject any request without a matching `Authorization: Bearer` token
([configuration guide](https://lemonade-server.ai/docs/guide/configuration/)).
Give this extension the same credential via the environment:

```bash
export LEMONADE_API_KEY="s3cret"              # local server
export LEMONADE_LAN_OFFICE_API_KEY="s3cret"   # the `office` LAN entry
```

LAN key variables are `LEMONADE_LAN_<NAME>_API_KEY` with the server name
uppercased and `-` mapped to `_` (`rack-2` → `LEMONADE_LAN_RACK_2_API_KEY`).
The `LEMONADE_LAN_` prefix is deliberate: an unprefixed `admin` entry would
derive `LEMONADE_ADMIN_API_KEY` — the local server's admin-fallback variable —
and silently share one key; lemonade also owns `LEMONADE_<PROVIDER>_API_KEY`
for cloud providers. For the local server `LEMONADE_ADMIN_API_KEY` is
accepted as a fallback when
`LEMONADE_API_KEY` is unset — lemonade's own clients prefer the admin key,
but this extension only touches regular endpoints, so it prefers the
least-privileged standard key. The key rides on every request the extension
itself makes — discovery (`GET /v1/models`) and `/lemonade-probe` completions
— and is handed to omp as the provider credential, so chat completions carry
it too. A missing key surfaces as a `/v1/models returned HTTP 401 — server
requires an API key; set <VAR>` warning naming the variable to set; a wrong
key returns a bare 401 and an empty roster. Over plain `http://` the bearer
token is
visible on the wire: put LAN servers behind TLS (`https://` base URLs) when
the key matters.

## Unlabeled reasoning models

Lemonade derives its `reasoning` label from registry metadata, not from the
GGUF chat template, so thinking models can be served without it. These are
tracked per server in `extra-reasoning.local.json` (gitignored — the lists
are machine-local, never committed), keyed by server name (`local` plus the
LAN names):

```json
{
  "servers": {
    "local": {
      "Some-Model-That-Reasons": true,
      "Some-Model-Without-Reasoning": false
    },
    "office": {
      "Another-Model-That-Reasons": true
    }
  }
}
```

A `true` value means the probe found `reasoning_content`; `false` means it was
probed and emitted none, so later runs skip it too. Deleting an entry (or
running `/lemonade-probe --all`) makes the model get probed again.

The same file carries a `ladders` map — server name, then model ID, then the
effort levels that model's chat template actually implements (see
[Effort ladders](#effort-ladders)), including the full canonical set when a
validating template accepts every level, or the default ladder when the server
does not validate `reasoning_effort` at all. `/lemonade-probe` probes each
reasoning model once and records its result; a model with no entry has never
been probed and keeps the default ladder.

A model's verdict is per server: the same model ID served by two machines with
different builds gets probed (and can differ) on each.

See `extra-reasoning.example.json` for the shape. A missing file (fresh
checkout) degrades to label-only detection; a corrupt file warns once and also
degrades. A legacy flat `{"extraReasoning": {...}}` file (single-server era)
is read as the `local` server's list; it is migrated to the `servers` shape
the next time `/lemonade-probe` writes the file. Models with the server
`reasoning` label always keep their ladder.

## Updating the lists: `/lemonade-probe`

Inside an omp session, run:

```
/lemonade-probe                 # all servers: local + every LAN entry
/lemonade-probe office          # only the `office` server
/lemonade-probe local kitchen   # any combination
/lemonade-probe --all           # re-probe recorded models too
/lemonade-probe office --all    # re-probe one server, recorded models too
```

For each selected server it probes every chat model that lacks the
`reasoning` label and isn't already recorded for that server, with a small
completion request (`"What is 17*23? Think briefly then answer."`,
`max_tokens: 512` — trivial prompts don't elicit reasoning on all models), and
records `true` (carries `reasoning_content`) or `false` (emits no reasoning)
for it in that server's bucket in `extra-reasoning.local.json`. When a model
is detected as a reasoner, its effort ladder is probed immediately while that
model is still loaded, rather than reloading it for a separate ladder pass.
Probes run sequentially with a 120 s budget each; cold models JIT-load on
first probe and can take minutes. It also
drops entries in a probed server's reasoning bucket and its
[`ladders`](#effort-ladders) map for models no longer on that server (gone
from its `/v1/models`), so neither list accumulates dead entries — it
rewrites the file whenever it adds, updates, or removes something. An
unreachable or malformed server is reported and skipped: its bucket is
neither pruned nor probed, so a transient failure can never wipe it. A bucket
belonging to a server that is no longer configured in the current environment
(e.g. a LAN entry dropped from `LEMONADE_LAN_SERVERS`) can never be pruned — it is
reported so, and kept until that server returns or you delete it by hand.
By default, models already recorded (a true/false reasoning verdict in the
bucket or a learned effort ladder) are skipped, so re-runs only probe new
models; pass `--all` to re-probe every chat model, including already-recorded
ones (true and false verdicts alike), after changing a chat template or
re-downloading a checkpoint. After it reports
additions, run `omp models refresh <provider>` (e.g. `omp models refresh
lemonade-office`, or `lemonade` for the local server) to apply.

## Effort ladders

The extension advertises `low, medium, high` for every reasoner, with
`medium` as the default. That is a guess, and llama.cpp checks it:
`reasoning_effort` is validated against the model's **chat template**, so a
template that implements only part of the ladder answers a request at a
missing level with a 400:

```
reasoning_effort "medium" is not supported by the chat template,
supported levels: low, high, xhigh
```

Verified on the office server: `Qwen4-35B-A3B-GGUF` (llamacpp recipe)
implements exactly `low, high, xhigh` — no `medium`, no `minimal`, no `max`.
Because `medium` was the advertised *default*, any session that left
`--thinking` alone or picked `medium` hit that 400. Other reasoners on the
same server accept the full ladder (`Flint-GGUF`,
`BugTraceAI-CORE-Ultra-27B-Q6`, `Gemma-4-26B-A4B-it-GGUF`,
`Qwen3.8-27B-Gufo` all take `low/medium/high/xhigh`), and the `gufo`-recipe
`Qwen4-35B-A3B-Gufo` accepts `none/minimal/low/medium/high/xhigh/max` — the
restriction is per template, not per model family, so it cannot be fixed by
a blanket ladder.

`/lemonade-probe` therefore also learns the real ladder. For every reasoning
model on the selected server — reasoning-labeled or probe-detected — that has
no recorded ladder yet it sends one cheap sentinel request with an invalid
`reasoning_effort`, `max_tokens: 16`:

- If the server **rejects** the sentinel and names the supported set
  (llama.cpp's "supported levels: ...", the template's "Supported efforts
  are ...", or lemonade's "must be ..." enumeration), that set is recorded.
  Rejections can arrive as 400/422 or as a 500 from a Jinja template's
  `Unknown reasoning_effort` exception (seen on `Inkling-2-Mini-GGUF`). A
  real server failure such as a model load error is reported with its message
  and keeps the current ladder for retry.
- If it rejects the sentinel without naming a set, the probe falls back to
  the canonical levels (`minimal, low, medium, high, xhigh, max`), recording
  the individually accepted ones and stopping early if a later rejection
  names the set.
- If it **accepts** the invalid sentinel, the template does not validate
  `reasoning_effort` (it ignores the parameter), so the probe records the
  default `low, medium, high` ladder rather than falsely advertising all six
  levels. This is common on llama.cpp-backed models; gufo-recipe wrappers
  validate the enum and are recorded with their real set.

A model whose probe fails for transport/auth/server reasons keeps whatever
ladder was already recorded (or the default) and is retried on the next run.
Recorded levels are ordered omp's way (`minimal, low, medium, high, xhigh,
max`) and `off`/`none` is dropped from them: thinking-off is not a ladder
rung, it rides `reasoningDisableMode: "none-effort"`, which lemonade accepts
as `reasoning_effort: "none"` — verified to suppress reasoning on both Qwen4
variants.

Once a ladder is recorded, `defaultLevel` follows it onto a rung the template
implements (`medium` when present, else `high`, else the last level), so the
default request can never land on a missing level. In
`omp models find lemonade-<name>`, `Qwen4-35B-A3B-GGUF` then reads
`low,high,xhigh` while its Gufo sibling still reads `low,medium,high`.

Ladder entries are pruned with the reasoning bucket: a model that leaves the
server takes its learned ladder with it, so a model that later returns under
a different chat template is re-probed rather than served a stale ladder.

Re-run `/lemonade-probe --all` and refresh after re-downloading a model or
changing a checkpoint: the ladder is a property of the template the server
loaded, not of the model ID. Default runs skip models whose ladder is already
recorded.

## SystemOne decision models

Lemonade serves native decision/classification models (such as Cloudflare CLEF,
Laya, Julia-1, and FLM d1/d3) at `POST /v1/systemone` when registered with both the
`classification` and `systemone` labels. Discovery uses Lemonade's default
downloaded-only `/v1/models` listing, so undownloaded catalog entries are not
registered. Discovery registers these entries as
omp `kind: "judge"` models on the companion judge provider using omp's
`nace-systemone` adapter — keeping them out of chat pickers while making them
selectable for `modelRoles.judge` (used by `find`, `prewalk`, `eval` `judge()`,
auto-thinking, and git AI staging). For example, use
`modelRoles.judge: lemonade-office-judge/Clef-Flash-Vision`:

- **Endpoint roots:** Chat providers use `<server>/v1`; companion judge
  providers use `<server>` (without `/v1`). Judge requests therefore hit
  `POST <server>/v1/systemone` with the server's bearer key when configured.
- **Context fallback:** When context metadata is absent, judge rows use a 32K
  window rather than the chat default of 128K.
- **Vision detection:** Custom `/v1/pull` registrations frequently omit the
  `vision` label even with a multimodal projector attached. Image input is
  advertised when any of these holds:
  1. `labels` includes `vision`;
  2. `recipe` is `flm` (SystemOne-gated FLM decision models read images
     natively without an `mmproj` file);
  3. `checkpoints.mmproj` is set (and `checkpoint_status`, when present, does
     not mark `mmproj` as absent).
- **`/lemonade-probe`:** SystemOne models do not serve `/v1/chat/completions`
  and have no reasoning/effort ladder, so `/lemonade-probe` reports them in its
  per-server summary and skips chat probing.
- **Wire caveats:** omp's `nace-systemone` adapter matches Lemonade's top-level
  `images: ["data:image/…;base64,…"]` format, enforces up to 8 PNG/JPEG/WebP
  images (3 MB total), and replaces literal base64 media data URLs embedded
  inside text `state`/`questions` with placeholders. Lemonade aliases (e.g.
  `decision`) may not appear in `/v1/models` (observed on `user.*`
  registrations), so select the model ID reported by `/v1/models` (e.g.
  `lemonade-office-judge/Clef-Flash-Vision`).

## Output cap

omp needs a per-model output cap (`maxTokens`), and lemonade reports one only
for `cloud`-recipe models: the server writes `max_output_tokens` plus its
OpenAI alias `max_completion_tokens` from the limits it parsed out of the
upstream provider's model entry, and omits both when the value is zero. Local
llama.cpp / FLM models report nothing — GGUF metadata carries only the trained
context, llama.cpp starts without a generation cap (`n_predict: -1`), the router
injects no default, and `POST /api/show` answers `num_ctx -1`. Their ceiling is
the runtime window minus the prompt.

Discovery therefore takes the first of:

1. `max_output_tokens`, then `max_completion_tokens` — any positive integer,
   clamped to the context window;
2. `contextWindow - 8192`, capped at 32768 and floored at 1024.

Both rules measure against the effective window, so pinning a smaller
`ctx_size` in lemonade lowers the cap with it. The 32768 ceiling keeps a
256K-window model from turning a runaway generation into hours of local
decoding; the headroom stops a small-window model from advertising an output
cap that fills its own window (the 32K-context `BugTraceAI-CORE-Fast`:
32768 → 24576). Overshooting is harmless either way: llama.cpp truncates at
the window instead of rejecting the request (verified — `max_tokens:
1000000` on a 262144-token model returns a normal `stop`), and omp re-fits
every request's cap to the room actually left
(`fitOutputTokensToContextWindow`).

## Verification

- `omp models find lemonade` — chat roster with thinking ladders on reasoners
- `omp models find lemonade-<name>` — the same for a LAN server's chat roster
- `omp models --kind judge lemonade-judge` / `lemonade-<name>-judge` —
  discovered SystemOne judge models
- `omp -p --model lemonade/<id> --thinking high "Reply with exactly: ok"`
- `omp -p --model lemonade-<name>/<id> "Reply with exactly: ok"`
- `modelRoles.judge: lemonade-<name>-judge/<id>` — native SystemOne judgments

## Notes and limitations

- **Newly downloaded models stay invisible until the cached roster is
  refreshed.** omp persists every `fetchDynamicModels` result into
  `~/.omp/agent/models.db` and serves that snapshot for ~24 h without
  re-reading `/v1/models`; for extension-registered providers it is treated
  as the authoritative catalog, and the extension config surface exposes no
  TTL or always-refetch option to shorten it. So models you download on the
  lemonade server after the last refresh do not appear in `omp models` or
  model pickers until the snapshot expires or you run `omp models refresh
  lemonade-<name>` for chat or `omp models refresh lemonade-<name>-judge` for
  SystemOne models (bare `omp models refresh` refreshes every provider).
  The tell: `/lemonade-probe` reads the server live, so it can probe or prune
  models that `omp models` does not list — that gap means the cache is stale,
  not that discovery failed. Note the refresh runs out-of-process: a session
  already running keeps the roster it hydrated at startup, so start a new
  session after refreshing to select the new models. (Restarting alone is not
  enough *before* refreshing — startup reuses a cache younger than 24 h.)
- When no key is configured, the provider sends a placeholder
  `Authorization: Bearer LEMONADE_API_KEY_PLACEHOLDER` header: omp extensions
  require a credential field for custom providers, and a keyless lemonade
  ignores the header. With a key configured (see
  [API keys](#api-keys-optional)) the real key replaces the placeholder on
  every request, including this extension's own discovery and probe fetches.
- Effort levels route through OpenAI `reasoning_effort`; lemonade forwards
  values other than `"none"` verbatim to llama.cpp, which validates them
  against the model's chat template — a level the template lacks is a 400,
  not a silent downgrade. See [Effort ladders](#effort-ladders) for how
  `/lemonade-probe` learns each template's real levels and why
  `Qwen4-35B-A3B-GGUF` differs from its Gufo sibling.
- See [Output cap](#output-cap) for how `maxTokens` is chosen and why most
  lemonade models report no cap at all.
- Because the window follows the effective `context_length`, a model's
  advertised window (and its derived cap) can move between refreshes: lemonade
  auto-tunes `ctx_size` to the memory left for the KV cache, so loading other
  models or editing `ctx_size` changes what one refresh reports. Re-run
  `omp models refresh lemonade` after such a change.
- A prompt that exceeds the server's loaded `ctx_size` can come back as
  **HTTP 200 with an empty completion**, not a 400: lemonade relays backend
  `exceed_context_size_error` rejections through its SSE stream with the
  status code lost (observed: a 310K-token prompt against `--ctx-size
  262144`). omp's openai-completions transport can only see the 200, so
  the session shows an empty assistant reply (if the relayed stream also
  carries a benign finish chunk, omp's empty-completion retry may first
  burn its replays on the deterministic failure). The advertised
  `contextWindow` is the one lever keeping omp's compaction under the
  server limit, so on an unexplained empty response first check for a stale
  window (the preceding bullet) and re-run `omp models refresh lemonade`;
  `/lemonade-probe` likewise reports empty completions as unknown outcomes,
  never as "no reasoning content". Restoring the lost status code is an
  upstream lemonade fix.
- Thinking levels are selected via `--thinking` / `/thinking`; the
  `lemonade/<id>:high` selector suffix does not resolve for
  extension-registered models.
- The durable fix for unlabeled reasoners is upstream: lemonade already
  auto-detects tool-calling/vision from GGUF metadata (`gguf_capabilities.h`)
  but not reasoning — an issue/PR there would retire the local JSON file.
