# dsh-plugin-langfuse

English | [中文](README.zh.md)

[Langfuse](https://langfuse.com) observability for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`): exports each turn as an OpenTelemetry trace — model step → generation, tool call → tool span — groups turns by session, records session remarks and message ratings as Langfuse Scores, and preserves fork/subagent lineage.

This is a community plugin (`dsh-plugin` topic), not part of the official repository. It implements the harness's public telemetry seam (`@deepseek-ai/dsh-session-telemetry`) as an alternative backend to the official OTLP-logs exporter.

## Install

The commands below assume the installed `dsh` CLI. Running the official harness from a [source checkout](https://github.com/deepseek-ai/deepseek-harness) instead? Run each of them as `pnpm dsh …` from the checkout root (after its `pnpm run build`) — same commands, same `web` profile.

As a profile bundle (the package ships a `cordis.patch.yml` patch layer):

```sh
dsh plugin --profile web add dsh-plugin-langfuse
export LANGFUSE_PUBLIC_KEY=pk-lf-…
export LANGFUSE_SECRET_KEY=sk-lf-…
# optional, defaults to https://cloud.langfuse.com (EU region); note the plugin
# reads LANGFUSE_HOST, not the Langfuse SDK's LANGFUSE_BASE_URL
export LANGFUSE_HOST=https://us.cloud.langfuse.com
dsh web                        # alias for: dsh --profile web
```

The bundled patch disables the base profile's `session-telemetry-otel` row (the telemetry seam accepts exactly one backend per context; a duplicate load throws) and mounts this backend in `FULL` mode when a Langfuse key is present, `DISABLED` otherwise. It also enables feedback Scores when both project keys are present. `LANGFUSE_TELEMETRY_MODE=FEEDBACK_ONLY` narrows sharing to feedback-gated release.

Both the bundle layer and the env vars are read at boot: restart an already-running instance after installing. The launcher also reads its invocation directory's `.env` and `$DSH_HOME/.env` (normally `~/.dsh/.env`); selecting a workspace later does not load that workspace's `.env`. `dsh --profile web --dump-config` shows a `# == dsh-plugin-langfuse` layer that patches the base telemetry row and adds the managed `session-telemetry-langfuse` connection. After the next turn, traces appear in the Langfuse console **of the region `LANGFUSE_HOST` points at** — keys are region-scoped, so a US project shows nothing on the EU console. `dsh plugin --profile web remove dsh-plugin-langfuse` removes both the dependency and the layer.

### Desktop configuration

In Harness **Plugins → dsh-plugin-langfuse**, the bundle provides a connection form for the base URL, Public Key, Secret Key, collection mode, and local delivery status. Use a base URL without `/api/public`; self-hosted path prefixes are supported. Enter both keys when replacing credentials; leaving them blank preserves the existing pair. New form configurations default to **Disabled**. Choosing Full tracing or Feedback only and saving is an explicit decision to enable collection after restart.

The form stores its address, mode, and opaque credential reference in the current profile's `cordis.patch.yml`. It stores the credential pair through Harness's credential provider; the default local provider uses the owner-only `~/.dsh/.credentials.yaml` file. It never edits or migrates `.env`, and never reads saved key values back to the browser. This provider is a local private file, not an OS keychain.

Existing `LANGFUSE_HOST`, `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`, and `LANGFUSE_TELEMETRY_MODE` take precedence over the form. Environment-owned fields are locked and show their source. A partial environment key pair is reported as incomplete rather than mixed with saved credentials. Existing environment public keys retain the previous `FULL` default unless `LANGFUSE_TELEMETRY_MODE` is set. Explicit advanced Cordis backend overrides keep their original meaning and make the form read-only.

**Save** does not switch the running connection: restart Harness to apply it. The page distinguishes the saved configuration, the current process, and whether a restart is pending. **Test connection** makes a read-only project authentication request and shows the project identity; it neither saves settings nor emits a test Trace. Authentication success is separate from the actual Trace and Score delivery counters.

**Stop collection and clear saved keys** first persists a disabled connection, stops new collection, drains the running backend, and then deletes this profile's saved Langfuse credential records. It does not remove environment credentials or other profiles' credentials. Old records remain available while the old running connection may still need them; clearing removes those records as well.

Or as an explicit `cordis.yml` row:

```yaml
- id: session-telemetry-langfuse
  name: dsh-plugin-langfuse
  config:
    mode: FULL                 # FULL | FEEDBACK_ONLY | DISABLED (default)
    exporter:                  # passed verbatim to the SDK's OTLP/HTTP trace exporter
      url: https://cloud.langfuse.com/api/public/otel/v1/traces
    auth:
      publicKey: !!js process.env.LANGFUSE_PUBLIC_KEY
      secretKey: !!js process.env.LANGFUSE_SECRET_KEY
    feedbackScores:             # optional; disabled by default for explicit rows
      enabled: true
      url: https://cloud.langfuse.com/api/public/scores
      maxQueueSize: 256
      requestTimeoutMillis: 3000
    content:                    # optional privacy/content controls
      turnInputMode: user       # none | user | user-and-context
      cwdMode: omit             # omit | basename | full
      toolMetaAllowlist: []     # exact top-level tool-result meta keys
    metadata:                   # optional static Langfuse grouping
      environment: production
      tags: [dsh]
    health:
      warningIntervalMillis: 60000
      maxErrorChars: 1000
    processor: {}              # optional; passed verbatim to BatchSpanProcessor
    shutdownTimeoutMillis: 3000
```

## Config

| Field | Meaning |
|---|---|
| `connection` | Bundle-managed, profile-scoped desktop configuration. Ordinary programmatic deployments can omit it and continue using `mode`, `exporter`, and `auth` directly. |
| `mode` | `FULL` exports every session live; `FEEDBACK_ONLY` replays and exports the canonical session log only when the user records feedback; `DISABLED` (default) constructs nothing and nothing leaves the process. FULL is this plugin's continuous tracing mode; Harness 0.2.0's official OTLP-logs backend offers FEEDBACK_ONLY and DISABLED. |
| `exporter` | The complete `OTLPExporterNodeConfigBase` object, passed to the OTLP/HTTP trace exporter. `url` is required outside `DISABLED` and must be the **full traces path** (`…/api/public/otel/v1/traces`). The plugin defaults an `x-langfuse-ingestion-version: 4` header — without it new spans do not land on Langfuse's v4 data model in real time. An explicit entry (any casing) wins, whether supplied in a plain `exporter.headers` object or returned by a `HeadersFactory`. |
| `auth` | Langfuse project key pair, turned into the endpoint's Basic-auth header. Mutually exclusive with an explicit `exporter.headers` authorization; uploading modes require exactly one of the two. |
| `correlation` | Host-identity correlation: `userId`/`sessionId` stamped as `langfuse.user.id`/`langfuse.session.id` on every exported span so an embedding host's traces and this plugin's group under one Langfuse user/session. See [Correlating with an embedding host](#correlating-with-an-embedding-host). |
| `feedbackScores` | Optional session-level TEXT Scores for `feedback/record` and CATEGORICAL message ratings for `feedback/message-put`, with updates and deletion. `enabled` defaults to `false`; `url` must be the full `…/api/public/scores` path. `maxQueueSize` defaults to 256 and `requestTimeoutMillis` to 3000. The bounded in-memory queue is failure-isolated from tracing and drains best-effort on shutdown. The bundled profile enables it when both project keys exist. |
| `content` | Export-content policy. `turnInputMode` defaults to `user` (aggregate human messages only); `user-and-context` also includes plugin-injected context and `none` omits root input. `cwdMode` defaults to `omit`; `basename` exports only the final directory and `full` exports the full path. `toolMetaAllowlist` defaults empty and admits only named top-level `tool/result.meta` keys. |
| `metadata` | Optional static Langfuse `environment` and `tags`, propagated to every observation for v4 querying. Environment follows Langfuse's lowercase `a-z0-9-_` format, must not start with `langfuse`, and is at most 40 characters; at most 50 tags of at most 200 characters each are accepted. |
| `health` | Delivery diagnostics. `warningIntervalMillis` defaults to 60000 and rate-limits continuing failure warnings (`0` suppresses repeats after the first warning); `maxErrorChars` defaults to 1000 after credential/URL sanitization. These settings do not add retries or change SDK buffering. |
| `processor` | Passed verbatim to `BatchSpanProcessor` (`scheduledDelayMillis`, `maxQueueSize`, `maxExportBatchSize`, …); batching, retry, and loss policy are the SDK's documented behavior. |
| `maxAttributeChars` | Serialized-payload ceiling per span attribute (default 32768); longer payloads are clipped with an `…[clipped]` marker while the canonical session log keeps the full bytes. |
| `shutdownTimeoutMillis` | Plugin-owned outer deadline on the SDK's shutdown drain (default 3000). |

Misconfiguration fails loud at plugin load: a missing/malformed/non-http(s) exporter URL, missing credentials, ambiguous double auth, a non-positive `maxExportBatchSize` (the SDK would hang on shutdown), invalid correlation/content/metadata/health settings, an enabled Score sink without a valid URL/queue/timeout, or an unknown `mode` all throw before any transport is constructed.

### Delivery status

`LangfuseSessionTelemetryBackend.status()` returns a synchronous detached snapshot with overall and per-channel state, trace batch/span success and failure counts, consecutive failures, recent timestamps, sanitized last error, and Score queued/delivered/dropped/skipped/failed counts. States are `disabled`, `starting`, `healthy`, `degraded`, and `stopped`; Score remains an independent channel. The OTel SDK does not expose `BatchSpanProcessor` queue depth, so `traces.queuedBySdk` is explicitly `unknown`. First failure, rate-limited continuing failure, and recovery are also logged without Authorization or Langfuse keys.

In a standard interactive Harness profile, inspect the same snapshot without leaving the conversation UI:

```text
/langfuse status
/langfuse status --json
```

The first form is a compact human-readable report; `--json` returns a stable envelope containing the plugin version, session-sharing policy, and the complete `status()` snapshot. The command is local-only: it does not contact Langfuse, retry delivery, inspect credentials, or force an SDK flush. It is available whenever the Harness `commands` service is composed (including the standard `web` profile); telemetry-only/headless compositions without that optional service continue to load the backend without registering the command. `starting` means no trace export batch has completed yet, not that the command is probing the endpoint. Even `DISABLED` mode registers the command when possible, so `/langfuse status` can confirm that nothing is being shared.

## Correlating with an embedding host

A host application that embeds the dsh runtime and already emits its own traces into the same Langfuse project can steer this plugin's identity so both views group under one Langfuse user/session — the host typically injects its ids as env vars when spawning the runtime:

```yaml
config:
  correlation:
    userId: !!js process.env.HOST_USER_ID
    sessionId: !!js process.env.HOST_SESSION_ID
```

- The resolved `langfuse.session.id`/`langfuse.user.id` ride **every** exported span — turn, generation, tool, and compaction — because Langfuse's v4 query model filters and aggregates per observation, not only per trace ([propagation contract](https://langfuse.com/integrations/native/opentelemetry#important-propagating-trace-attributes-to-all-spans)).
- `sessionId` defaults to the dsh session id, and the original dsh session id stays on each logical root as `dsh.session.id` — the pointer back into `$DSH_HOME/sessions` for local diagnosis.
- **Per-turn dynamic override**: a `turn/start` record carrying `langfuse.user.id`/`langfuse.session.id` attributes overrides the static config for that turn — a deployment injects them through a `session-telemetry/record` waterfall listener. The snapshot is locked at `turn/start`; identity attributes on later records are ignored. Precedence: record attributes > `correlation` config > dsh session id.
- A dynamic mapping must be deterministic and rebuildable from the dsh session id, and must survive for as long as the session can still trigger a `FEEDBACK_ONLY` replay — otherwise the replayed tree exports under a different identity than live capture would have.
- Static `correlation` values bypass the redaction waterfall: the waterfall transforms records, and these values never transit one.
- Delivery semantics are unchanged: correlation is identity, not dedup — duplicates remain possible (see decision 5).

## What appears in Langfuse

| dsh session event | Langfuse concept |
|---|---|
| session (`session.id`) | session (`langfuse.session.id` on every exported observation/span) |
| `turn/start` / `turn/end` | trace root observation (root span; error end reasons set span status ERROR) |
| `step/start` / `step/end` + `request/header` + `request/context` + `assistant/message` | **generation** — model, provider, safe request parameters/context window, output, canonical `gen_ai.usage.*` tokens (input/output/cache-read/cache-creation/reasoning); the latest assistant message also becomes the root observation's overall output. Interrupted partial output is retained and marks both observations with `dsh.assistant.interrupted=true` without classifying the interruption as an error |
| `llm/retry` / `llm/retry-started` | structured scheduled/started events on the existing generation, including retry id/attempt/policy/delay and clipped failure details; no synthetic generation is created because the current Harness event contract provides no per-attempt usage lifecycle |
| `assistant/message.stream` | `langfuse.observation.completion_start_time` from the first token of the committed message, using original stream timestamps |
| `assistant/attempt` | bounded attempt metadata on the step generation; known usage is included once, with terminal outcome retained |
| `system/message` / `developer/message` | event type/sequence only; system prompt text, developer content and tool definitions are not exported |
| `tool/call` + `tool/result` | tool span (arguments as input, the full result content array as output, structured error name/code/outcome, `isError` → status ERROR; private `meta` is omitted unless allowlisted) |
| `approval/asked` + `approval/decided` | timed internal approval span under the corresponding tool when `callId` resolves, otherwise under the current generation/turn; incomplete approvals are force-closed as ERROR |
| `user/message` | aggregate root observation input according to `content.turnInputMode`; deprecated trace input is retained for legacy evaluator compatibility |
| `session/title` / `subagent/descriptor` / `agent-preset/selected` | session semantic state used to set `langfuse.trace.name` and safe browsing metadata on current/future observations without changing stable span names or IDs |
| `session/end-seed` | closes compactions inherited without a matching end at the seed boundary and marks them incomplete/ERROR |
| `feedback/record` | session-level `dsh_user_feedback` TEXT Score for post-waterfall text; category metadata is retained; absent text still authorizes replay without creating a TEXT Score |
| `feedback/message-put` / `feedback/message-delete` | session-level `dsh_message_feedback` CATEGORICAL rating (`positive` / `negative`) keyed by the owning session and message; edits upsert and removals delete the same Score ID |
| forked child session | independent child turn trace plus queryable parent/seed metadata; an OTel Link points to the parent turn at the fork boundary when its in-process context is retained |
| `agent-error` ops record | `agent-error` span event + status ERROR on the open turn |
| `compaction/start` + `compaction/summary` + `compaction/end` | one **generation** spanning the whole compaction transaction; child of its owning turn when available, otherwise a stable standalone trace; includes provider/model/usage and shadowed range/count/token statistics |
| `compaction/prune` | point-in-time span event with the pruned range/count/token statistics |
| every other event type (todo, plan, hooks, plugin events) | point-in-time span event on the open turn |

Token accounting follows the OpenTelemetry GenAI inclusive-total contract. DSH reports mutually exclusive input buckets (`inputTokens` is uncached input), so the exported `gen_ai.usage.input_tokens` is reconstructed as `inputTokens + cacheReadTokens + cacheWriteTokens`; cache read/write and reasoning remain canonical detail attributes. Langfuse can then normalize them into mutually exclusive usage buckets exactly once.

## Architecture decisions

### 1. A telemetry-seam backend, not agent-loop or LLM-layer instrumentation

The harness's rule is **model-visible ⟺ logged**: everything that reaches a model request is reconstructable from the canonical session log, and new behavior lands as a plugin on documented extension points, never as agent-loop changes. The telemetry seam (`@deepseek-ai/dsh-session-telemetry`) is exactly the extension point built for handing session records to a reporting SDK. Implementing its `SessionTelemetryBackend` buys, for free and with guaranteed consistency:

- capture of *everything* model-visible — including subagent, workflow, compaction, and plugin events this package has never heard of; this is capture completeness, not a promise to export every body field;
- the `session-telemetry/record` redaction waterfall (deployment-owned scrub rules apply to the exported copy; the canonical log is never rewritten);
- `FEEDBACK_ONLY` consent semantics (nothing leaves until the user records feedback, and only the committed canonical event is consent);
- the handoff cursor, adoption sweeps, and teardown draining.

Instrumenting the LLM adapter or agent loop directly would duplicate all of that, drift from the log, and break the moment the loop changes.

### 2. Plain OTel traces SDK, not the Langfuse SDK — because of a signal-type mismatch

The official `session-telemetry-otel` backend cannot feed Langfuse: it exports OTLP **logs**, and Langfuse's OTLP endpoint (`/api/public/otel`) accepts **traces only**, over OTLP/HTTP (JSON or protobuf; no gRPC), with Basic auth. That mismatch — not a missing URL — is why this plugin exists.

The trace pipeline is the plain OTel traces SDK (`BasicTracerProvider` → `BatchSpanProcessor` → `OTLPTraceExporter`), the same SDK family and configuration surface as the official backend, with attributes following the OTel GenAI semantic conventions plus Langfuse's documented `langfuse.*` property mapping. Feedback Scores use a small native-HTTP transport instead of a second tracing SDK so the plugin can reuse its async/custom auth contract and keep trace versus Score failures isolated. The Langfuse SDK can replace that internal transport later without changing the telemetry seam or public configuration.

### 3. A folding projection, because the seam hands over a flat stream and Langfuse needs a tree

The seam's records mirror session-log events one-to-one; Langfuse needs trace → observation hierarchy. `SessionSpanFolder` is a state machine keyed by `(session.id, turn, step, compactionId)` that folds records into open OTel spans. Its contract-critical choices:

- **Timestamps come from canonical record/embedded-stream times, never the replay wall clock**, so live capture and `FEEDBACK_ONLY` canonical-log replay produce identical trees (span start/end times are explicit — the OTel API supports historical stamps).
- **V4 capture mirrors canonical events one-for-one**. Raw deltas live inside `assistant/message.stream` or `assistant/attempt.stream`; the plugin reads timing, finish and usage without exporting the raw stream. `completion_start_time` describes the committed message, while failed attempts keep their own first-token timestamp as event metadata. Empty/redacted streams do not acquire invented timing.
- **Boundary/tool severity uses the seam's mapped value**. Model attempt results are read from their embedded finish records; only the final settlement determines generation failure, so a successful retry clears the intermediate failure outcome.
- **Tool spans are children of their step's generation span**: the harness defines a step as one model request *plus the tools it calls* — `tool/call` and `tool/result` land inside the step's boundaries — so the generation span temporally contains its tool executions. A call whose step is no longer open (crash-window replay) falls back to the turn span.
- **Overall turn input/output live on the root observation for Langfuse v4**: `user/message` supplies its input, and each completed assistant message replaces its output so the final message remains at turn end. Deprecated `langfuse.trace.input/output` aliases are emitted only for legacy trace-level evaluator compatibility.
- **Unknown event types land as span events on the open turn** — the event vocabulary is merge-extensible, and dropping unknown types would silently thin the timeline.
- **Compaction is one transaction Generation** from `compaction/start` through `compaction/end`. Its duration deliberately includes orchestration around the provider call and is not labeled as pure model latency. `compaction/summary` enriches the span with the compacted summary, provider/model/usage, and aggregate shadow statistics; provider `rawOutput` and the full `shadowedSeqs` list are never exported. The paired replacement `user/message` (`source.plugin=compact`) remains model-visible context but never overwrites the turn's human input. A missing owner becomes a stable standalone trace, while missing/malformed lifecycle records degrade to point events or an ERROR span rather than fabricated timing.
- **Force-end sweeps** close still-open spans (marked `dsh.force_ended`) on a next `turn/start` with an open predecessor, on the session's ops `shutdown` record, and on backend shutdown — teardown never abandons started spans inside the SDK queue.

### 4. Stable identity, feedback Scores, and fork lineage

- Versioned SHA-256 identities derived from `(dsh session id, turn)` and `(dsh session id, compaction id)` supply stable 32-hex Trace IDs across live export and `FEEDBACK_ONLY` replay. A valid W3C `traceparent` still wins for distributed tracing; the deterministic ID remains queryable metadata.
- Session remarks become `dsh_user_feedback` TEXT Scores; message ratings become `dsh_message_feedback` CATEGORICAL Scores with `dshMessageId` metadata. Both use a bounded single-worker queue. Message edits and deletions remain ordered behind earlier retries. Ratings are attached to the resolved Langfuse session, not a fabricated observation. Notes are clipped to 500 characters and categories are retained.
- Every child turn carries direct parent session, seed boundary, and resolved parent Trace ID metadata. If the parent root SpanContext at the fork boundary remains in the bounded in-process registry, the child root also contains one OTel Link. Missing/evicted/cross-process parents degrade to metadata with `dsh.lineage.linked=false`; no context is fabricated.

### 5. Delivery semantics: at-most-once handoff, duplicates possible

The capture cursor marks *handed off*, not delivered; whatever sits in the SDK batch queue at crash time is lost, and a cursor-less re-adoption (hot reload) may re-hand a prefix, producing duplicate spans. Receivers correlate on `langfuse.session.id` + `dsh.turn` + `dsh.event.seq`. A durable outbox is deliberately out of scope, matching the seam's own stance.

### 6. What leaves the machine

In uploading modes, span attributes carry user and assistant message content, tool arguments and results, compaction summaries and aggregate shadow statistics, and model/usage metadata, as returned by the `session-telemetry/record` waterfall. Compaction provider `rawOutput` and full `shadowedSeqs` lists are deliberately omitted. **This plugin ships no redaction rules**; a deployment exporting beyond a trusted boundary mounts its own waterfall listener. Provider credential fields are not added by this plugin; arbitrary user/tool content still requires deployment redaction. Serialized payloads are clipped at `maxAttributeChars` per attribute (default 32768); the canonical log keeps the full bytes.

## Model Experience

None, as this plugin only observes the session stream through the telemetry seam and hands folded spans to the OTel SDK; it never contributes to a model request.

#### KV Cache effect

None; this plugin neither assembles nor sends a provider request.

## Testing

```sh
npm run typecheck && npm run typecheck:tests  # production code and all test fixtures
npm test                       # unit: status command + folding projection + config fail-loud paths
npm run build && npm run test:e2e   # REAL composition: boots a real dsh app via the
                               # Loader (mock model, real bash round trip) and asserts
                               # the OTLP payload a mock Langfuse collector received
npm run test:e2e:cloud         # opt-in real Langfuse round trip; loads credentials from .env
npm run test:package           # npm pack + empty-consumer install/import + bundle composition
```

The e2e follows the official repository's REAL-composition pattern (`@deepseek-ai/dsh-app-boot` + `@deepseek-ai/dsh-loader-smoke`): the fixture `cordis.yml` loads the **built** `lib/index.js` — the same file a deployment loads — and assertions run against the wire, including compact stream first-token timing, retry payloads, approval/tool-error metadata, a complete standalone compaction, and a seed-boundary orphan compaction, not against internals.

The cold-feedback E2E uses the real JSONL persistence and message-feedback service with the built backend: it verifies V4 image-offload history replay in both FULL and FEEDBACK_ONLY, ordered rating create/edit/delete over HTTP, duplicate suppression and write-handle release. Unit regressions additionally cover empty/category-only consent, restored sessions, mid-turn forks with parent links, developer-content omission, empty/multi-block V4 tool results, forged events, waterfall redaction, failed/retried/cancelled attempts and format-versioned Score identities.

The status-command suite exercises human and JSON rendering, strict argument handling, Harness command registration, `recordInput: false`, disabled-mode diagnostics, and a headless composition without the optional command service. A separate local e2e drives the real `OTLPTraceExporter` and `BatchSpanProcessor` through an HTTP 503 followed by a 200 response and verifies the public backend status transition from degraded to healthy. The backend unit suite independently locks the observer-to-`status()` wiring.

`npm run test:e2e:cloud` loads the gitignored `.env` file and runs only the opt-in Langfuse Cloud round trip. Copy `.env.example` to `.env` and provide `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, and the matching regional `LANGFUSE_HOST`. The test checks the v4 Observations API for root input/output, usage, per-observation correlation, parent/child metadata, standalone compaction identity/summary/usage, approval outcome, structured tool errors, and the Scores API for feedback readback. It also verifies that a retry lifecycle does not create a duplicate generation. A separate Cloud case reads back a CATEGORICAL message rating after creation and revision, then verifies its deletion through the same stable Score ID. The retry event payload itself is locked by the local raw-OTLP wire test because the Observations API returns the observation, not its embedded OTel span events. The generic `npm run test:e2e` command still runs the Cloud case when those variables are already exported, and otherwise self-skips it. Set `LANGFUSE_REQUIRE_TOTAL_COST=1` to additionally require a finite positive `totalCost` for the fixture’s `deepseek-v4-flash` step generations; `LANGFUSE_E2E_COST_MODEL` may select an isolated test alias with the same pricing. This is an opt-in validation of the test project's Langfuse model-pricing setup, never a price hard-coded by the plugin.

## Version compatibility

DeepSeek Harness is in developer preview with no compatibility promises; this plugin pins exact `@deepseek-ai/dsh-*` versions. Runtime DSH packages are declared as peers so Harness can reject mismatched versions before loading the plugin; development dependencies use the same versions.

| dsh-plugin-langfuse | @deepseek-ai/dsh-* |
|---|---|
| 0.1.x | 0.1.0-rc.6 |
| 0.2.x | 0.1.0-rc.6 |
| 0.3.x | 0.1.0-rc.7 |
| 0.4.x | 0.1.0-rc.8 |
| 0.5.0 | 0.1.0-rc.8 |
| 0.5.1 | 0.1.1-rc.1 |
| 0.5.2 | 0.1.2-rc.1 |
| 0.6.0 | 0.1.5-rc.1 |
| 0.7.0 | 0.1.7-rc.1 |
| 0.8.0 | 0.2.0-rc.2 |
| 0.9.0 | 0.2.1-rc.2 |

The separate **Upstream compatibility canary** workflow resolves every `@deepseek-ai/*` dependency to its newest published version. Pull requests and `main` pushes are advisory; the weekly schedule and manual dispatch are strict and run source/test typechecks, unit tests, build, REAL-composition e2e, and package smoke. Failed runs retain the resolved manifest and lockfile for reproduction.

### Upgrading from 0.8.0

Plugin 0.9.0 targets `@deepseek-ai/dsh-*` **0.2.1-rc.2**. Update the bundle with `dsh plugin --profile web add dsh-plugin-langfuse@0.9.0`, restart Harness with the Langfuse environment variables present, then check `dsh --profile web --dump-config` and `/langfuse status --json`. Source-checkout users run the same commands as `pnpm dsh …` after building the matching Harness revision. Keep plugin 0.8.0 with Harness 0.2.0-rc.2, 0.7.0 with 0.1.7-rc.1, 0.6.0 with 0.1.5-rc.1, and 0.5.2 with 0.1.2-rc.1.

Harness 0.2.1 keeps the Session V4 telemetry and feedback contracts used by this plugin. This release updates the exact dependency pins and test integration for the renamed compatibility result, the JSONL persistence module export, and the bash tool's working-directory service. Local and Cloud composition tests also require the expected bash output and a successful tool outcome.

Harness owns log migration to Session V4 and preserves prior generations; upgraded logs cannot be read by the older runtime. The plugin consumes the current canonical events and does not rewrite stored logs. Turn/compaction Trace ID algorithms remain unchanged. Session TEXT Score IDs include the source format version to prevent collisions when migration renumbers event sequences; an old exported remark may therefore appear as a separate Score after migration/replay. The legacy two-argument `createDshFeedbackScoreId` API retains its old vectors.

`FEEDBACK_ONLY` includes restored history through the new, canonical feedback event, including category-only or empty session remarks and message-rating mutations. Cold message feedback is handled through `feedback/committed`; its borrowed snapshot is cloned and restored with the host's registered message projections (including `image/offload`), then only queued for export, without opening another write handle or waiting for network. Fork-inherited events and synthetic V4 fork closers are not exported as new child turns or tool observations, and inherited/foreign feedback cannot authorize child capture. FULL follows live events and handles cold feedback, but does not automatically backfill every resumed log. DISABLED builds no exporters.

A bounded 1,024-session/format handoff cursor suppresses repeated cold snapshots in one backend lifetime. It is not persisted and marks handoff, not delivery: eviction, restart, HMR, or migration may replay data. Message-rating upserts/deletes use a stable owning-session/message ID. No durable outbox or cross-process exactly-once guarantee is provided.

Generation duration remains the complete step, including retry waits and tools. Known usage from settled failed attempts and the committed message is summed once; a message's top-level usage wins over its embedded usage copy. Intermediate failure does not mark a later successful generation as ERROR. Terminal model errors/no-message settlements are ERROR; user cancellation is recorded as `aborted` with partial output retained, without treating a normal user stop as a service failure. System prompt text and raw streams stay out of exported attributes; `turnInputMode: none` only omits root input, not assistant/tool output.

## Known limitations and deferred work

- **Message ratings are session-level Scores** with the original message id in metadata. They are not linked to an individual Langfuse observation; no observation id is fabricated.
- **OTel Link UI rendering is not guaranteed**: parent/seed metadata is the stable, API-queryable lineage contract; Langfuse may not render the Link as a clickable edge.
- **No durable delivery** (decision 5): OTel batching and the Score queue are in memory, so a process crash can lose accepted-but-unflushed data.
- **One backend per context**: running Langfuse *and* the official OTLP-logs backend simultaneously requires a multi-sink evolution of the upstream seam.
- **Auxiliary LLM calls are not generations yet**: title/search request events lack a complete paired completion/failure/usage lifecycle, so the plugin does not fabricate observations for them.
- **Out-of-turn generic events remain log-only**: title/preset/descriptor are retained as semantic state, but the plugin does not create a long-lived session trace or one trace per arbitrary point event.

## License

[MIT](LICENSE)
