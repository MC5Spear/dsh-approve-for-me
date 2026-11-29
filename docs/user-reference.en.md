# User reference

[中文](<user-reference.md>) · [English home](<../README.en.md>)

This reference describes `0.2.2-alpha.3+dsh.0.2.1-rc`. The approval core has been rebuilt, but this version **has not passed stable acceptance and is for alpha testing only, not unattended production work**. Relevant root or upstream revocations can be missed: this remains a serious, unfixed issue. Alpha delivery with that issue disclosed is permitted for this version; its severity has not been reduced and it has not been resolved. See [current issues (Chinese)](<issues.md>) for all defects and verification gaps, and the [changelog](<../CHANGELOG.en.md>) for changes. Older installations need the documentation at their installed commit.

| Task | Entry |
| --- | --- |
| Install, update, and check the source | [Installation](<#installation>) |
| Upgrade from the old core | [Migration](<#migration>) |
| Choose coverage | [Coverage](<#coverage>) |
| Save settings and choose models | [Settings](<#settings>) · [Models](<#models>) |
| Find defaults, ranges, and zero values | [All configuration](<#configuration>) |
| Human decisions, cancellation, denial, and failure | [Results](<#results>) |
| Data transfer, investigation, and retention | [Evidence and records](<#evidence-records>) |
| Diagnose, disable, and recover | [Troubleshooting](<#troubleshooting>) · [Removal](<#uninstall>) |

<a id="known-issues"></a>
## Before use

The plugin handles sandbox-escalation requests only within its coverage and only when they reach the DSH approval channel. Full-access operations that do not trigger approval are outside protection. Models can misjudge or follow injected instructions, and mandatory checks do not cover every dangerous action. Keep the host sandbox and back up important data.

**What information is used for review.** Commands, relevant conversations, and file contents needed for the decision are sent to the actual selected review model service. The plugin no longer redacts this material before sending it or asks for per-request permission to send raw text. It may include private information, passwords, or keys. Related paths outside the workspace may be read when the host permits it. Choose a provider suitable for that data and control host read permissions before enabling review. `fallback=ask` follows automatic review and cannot prevent a transfer that has already happened.

Current limitations include missed upstream revocations, repeated reconsideration caused by unchanged queued messages, failed selection of some model IDs, record views bypassing sensitive-content processing, and insufficient memory reclamation for long-running records and observations. See [current issues](<issues.md>) for effects and completion conditions. Describing the intended flow below does not mean those defects are fixed.

### New messages and cancellation

The normal flow checks relevant input changes known to the host before adopting an allow. If needed, it reviews again within the original deadline and the limit of two attempts. This candidate does not reliably cover all upstream changes and can repeatedly treat an unchanged queued message as new input.

**Sending a message is not an emergency stop.** To stop an unsettled approval, select Reject on a card that still accepts answers, or use a host action that actually cancels the original tool request and confirm cancellation. Closing or refreshing the page, or disconnecting, does not cancel server-side approval. A late message cannot retract an already settled allow. Keep actions that require a human decision every time outside this plugin's coverage, using a host flow with an actual human answerer.

<a id="installation"></a>
## 1. Install, update, and confirm

### 1.1 Version and environment

| Component | Current requirement |
| --- | --- |
| Plugin | `0.2.2-alpha.3+dsh.0.2.1-rc` |
| Host | DSH `0.2.1-rc.1` through `0.2.1-rc.5`, explicitly admitted one by one |
| Node.js | Plugin declaration: `>=20`; host dependency requirements also apply |
| Installer | pnpm; check with `corepack pnpm --version` |
| Local file investigation | Uses the host file service, not a plugin-specific Windows handle layer or `koffi` |

`+dsh.0.2.1-rc` identifies the compatibility line. It is build metadata, not another prerelease suffix, and does not affect normal semver precedence. Later RCs need updated declarations and separate verification; version exemptions do not replace adaptation. This candidate does not declare support for `0.2.0`, final `0.2.1`, or `0.2.2`.

`@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-typert-protocol`, `@deepseek-ai/dsh-llm-deepseek`, and `@deepseek-ai/dsh-launch-environment` must match the host RC and come from the same installation tree. `@deepseek-ai/cordis` must satisfy `~4.0.4`. Do not install a second, mismatched set of host interfaces. Normal loading does not establish Desktop, non-Windows, or complete path-alias verification.

### 1.2 Install from GitHub

The default source is the [GitHub alpha branch](<https://github.com/MC5Spear/dsh-approve-for-me/tree/adapt/dsh-0.2.1-alpha>), which supplies its currently published commit. Check the full installed version and revision, and read the issue register for that version. Do not assume a matching tag or Release attachment exists.

**Restarting interrupts tasks.** Before updating, save `mode=off`, switch the default and active sessions to standard permission presets, wait for tasks to finish or stop safely, and back up configuration and needed records. Restart a service from a management terminal outside its process tree.

Confirm the target profile (the named configuration loaded by the instance), Git, pnpm, and registry access. The example uses `web`; replace it for another profile:

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha
```

Branches advance. Keep the installed full revision or archive checksum for reproduction and rollback.

<a id="install-script-approval"></a>
### 1.3 Source directories, local packages, and installation failures

Get source into a separate deployment directory. Do not link an actively edited tree to an everyday instance:

```powershell
git clone --branch adapt/dsh-0.2.1-alpha https://github.com/MC5Spear/dsh-approve-for-me.git
cd dsh-approve-for-me
git rev-parse HEAD
```

After checking out a verified full revision, install direct dependencies from the source root, then install the directory:

```powershell
npm install --omit=dev --legacy-peer-deps
if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
dsh plugin --profile web add $PWD.Path
```

`--legacy-peer-deps` prevents npm from installing separate host interfaces; the host still needs to supply matching ones. If `node_modules` exists, first check resolution sources. Repair mismatched or mixed trees rather than bulk-deleting unknown dependencies.

Alternatively, create a local package from the source root. There is no product build step:

```powershell
$package = (npm pack --ignore-scripts --json | ConvertFrom-Json)[0]
if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
dsh plugin --profile web add (Join-Path $PWD.Path $package.filename)
```

This produces a local `.tgz`, not a registry publication. Identify a fixed artifact by its packaging revision, filename, size, archive SHA-256, and per-file manifest. Equal version numbers do not establish equal files.

An earlier public alpha directly depended on `koffi` and could encounter `ERR_PNPM_IGNORED_BUILDS`. This version removes that dependency and the dedicated reader; it needs no new script permission for the plugin. For an old installation warning, first check the version being installed. Do not install another `koffi` or enable scripts globally. If another dependency needs a script, check its name, version, source, and purpose before deciding through the host installer. Scripts run with the host account's permissions, not a tool's Allow once. Desktop recovery remains unverified.

### 1.4 Restart and first checks

1. Restart the host safely and reload the page.
2. Open Plugins → Installed → this package; check the full version and settings form.
3. Find `auto-approve`, but keep a standard preset initially. The host menu may display only “自动审批”; plugin settings support both languages. This is not the host's experimental Auto review (`auto`).
4. Confirm ordinary sessions work. Complete migration and coverage settings below, then test only with synthetic material and a harmless escalation.
5. Check final approval, actual route, records, and tool results. An allow is not execution success, and an operation without escalation cannot prove automatic approval works.

For loading failures, keep versions and sanitized errors and use a matching artifact, rather than bypassing admission. Retain the old package and configuration backup. Stop takeover before rolling back and check old configuration semantics; do not apply retired new-version fields blindly to the old version.

<a id="migration"></a>
## 2. Upgrade from the old approval core

This version changes how review material is sent. The following old mechanisms no longer participate: review-data redaction and withholding, raw-text send confirmations, the cross-turn authorization switch, sensitive-name blacklists and extra-directory grants, tool-round limits and uniform per-tool deadlines, cumulative cooldown, and layered capture/scan/backfill/model-byte denial budgets. Old fields can identify migration needs, but user configuration is not automatically rewritten. New writes to retired fields are rejected.

Model choices, mappings, per-session choices, explicit temperature, denial rules, languages, notices, human handling, concurrency, and applicable record settings remain. Persistent authorization is interpreted by task, target, conditions, and side effects; a technical turn or compaction does not expire it. “This operation only,” “this turn only,” actual limits, and revocations still apply. Every operation is reviewed separately.

### Accept the data-sending change

When legacy settings or version data are detected, settings show migration status and the change. Until accepted, the plugin does not take over, send review material, or cover newly delegated agents. The native host approval flow continues. Options are:

- Read and accept the change in local settings; acceptance is saved in the plugin state file.
- For remote or headless deployment, have the administrator explicitly set `migration.dataSendingAccepted: 'c71519d:data-sending-v1'` in this plugin's configuration and apply it through the host.
- Keep the old version or leave takeover disabled if the change is not accepted.

Acceptance is a data-processing choice, not permission for every business operation. Either acceptance path must exactly match the current baseline. Empty, stale, or corrupt state does not count. Do not enter the baseline merely to hide a warning. A fresh installation without legacy choices does not need fabricated migration state.

The default `reviewer.timeoutMs` is now `180000` ms; explicit old values remain. `0` still expires immediately, not an unlimited deadline. Old tool-round and five-second settings are retired even when left in configuration. Old single-file record rotation no longer applies; current disk defaults are `0/0`, disabling cleanup and allowing growth.

<a id="coverage"></a>
## 3. Choose coverage

Defaults are `enabled=true`, `mode=rules`, and `trigger.presets=['auto-approve']`. Installation does not select that preset as the host default. Its default sandbox and `ask` policy match `workspace-write`; the plugin handles matching escalations.

- `tools=[]` covers every escalation tool within scope; a nonempty list matches actual tool names.
- `trigger.presets=[]` matches no known preset, unlike an empty tool list.
- Unknown presets default to `trigger.unknown=skip`, leaving them to the host; `review` continues review.
- `allowEscalationTo` is the highest target that may be reviewed and allowed, not permission for everything below it.
- `mode=off` stops new takeover. `enabled=false` requires host reload to unregister. Requests not dispatched under the host's `never` policy are invisible to the plugin.

### Delegation and forks

The intended flow covers multi-level delegated agents according to the root session's preset. Parent assignments describe work but do not independently grant user authorization. Covered delegated agents use the same rules and review but have no human fallback; `fallback=ask` does not show a human card for them. User-forked sessions are treated as main sessions, use their own preset, and retain human approval.

**Root-preset following and exit from coverage are currently defective.** An already registered child may remain covered after the root leaves scope, and relevant upstream corrections may be missed. Do not infer safety from the preset name on the child page. To stop automatic handling, save `mode=off`, confirm in-flight requests have settled or been cancelled, and use a host flow with an actual human answerer.

Stopping coverage does not undo an approval policy already written to a child. Other host answerers handle later requests; no answerer never means automatic permission. Accepting migration or reenabling the plugin does not guarantee retroactive coverage of existing children. Confirm coverage before creating a task that needs it.

<a id="settings"></a>
## 4. Settings and models

### 4.1 Edit, save, and reset

Open Plugins → Installed → this package's details. Default reviewer and effort, review deadline, and unsuccessful-review handling are visible first. Seven other groups start collapsed; Save remains outside them. Mouse or keyboard Help expands explanations without changing drafts.

Saving requires host-local loopback access (`127.0.0.1` or `localhost`). Use local management or administrator configuration when a remote entry is read-only. Edit the draft, check errors and seconds readouts, then save and confirm effective values. Failed saves retain drafts; leaving discards unsaved edits. Save is disabled with no changes, invalid input, or a save in progress.

Custom setting means a user override, even when equal to the default. Restore default only stages removal and still needs Save. Read back to confirm inheritance was restored. If the host writes the inherited value back as a user override, the page reports an incomplete reset; an administrator can back up and remove only that field. Do not delete the whole configuration. There is no reset-all action.

Except fields marked Reload below, saved settings affect later requests. A current request should keep its model, deadline, and rule snapshot, but queued-route handling is defective; see [issues](<issues.md>). Looser shared capacity wakes the queue; tighter capacity does not preempt running work or reset deadlines. UI language changes apply on render.

Administrators manage fields without controls through the target profile's user configuration, normally `profiles/<profile-name>/cordis.patch.yml` under the host data directory. Back up and avoid concurrent settings writes. This shows one row, not a whole-file replacement:

```yaml
- id: approve-for-me
  name: dsh-approve-for-me
  config:
    mode: off
```

<a id="models"></a>
### 4.2 Select a reviewer

Save a global default in settings. The session input's reviewer control saves a choice for that session automatically; clearing restores inheritance. It appears only during takeover. The intended order is **session choice → acting-model mapping → global default**. An unavailable upper choice goes directly to the global default, not another mapping. An empty global default makes an independent call to the acting assistant's model. A configured but unavailable global default is a failure, not a reason to choose an arbitrary model. A readable catalog does not establish credentials or remote availability.

Use `provider/model` references. The first slash separates provider; later slashes belong to the model ID. **Current code incorrectly rejects valid model IDs containing internal slashes**; that failure does not establish provider incompatibility. Unspecified effort uses `low` when supported, otherwise the provider default. Unsupported explicit effort is omitted with a reason. Unspecified temperature is omitted; explicit finite `[0,2]`, including `0`, is passed unchanged. A provider rejection needs a corrected choice, not a silent replacement value.

Exact-provider mappings precede any-provider mappings. Duplicate conditions cannot be saved. The actual row shape is below. These are structural examples; use real catalog model names:

```json
{
  "match": { "provider": null, "model": "acting-model" },
  "target": { "provider": "review-provider", "model": "review-model" },
  "effort": ""
}
```

`match.provider=null` means any provider. `match.model` is a complete model ID; `target` separates provider and model. Legacy `reviewer.byParentModel` remains readable. Slash-containing old keys need confirmation of whether they meant a bare ID or a full reference; the catalog cannot establish intent. Untouched keys are not rewritten. Confirmation or editing moves a row to the structured format.

<a id="configuration"></a>
## 5. All effective configuration

Defaults apply to omitted fields only. Invalid types, duplicate conditions, and out-of-range values produce visible errors. Integers are non-negative safe integers, `0–9007199254740991`; millisecond fields are further limited to `0–2147483647`. Save below means settings-page saving for subsequent requests; Reload means applying host configuration/reloading. Zero and empty behavior are field-specific.

### 5.1 Coverage and human handling

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `enabled` | boolean | `true` | `false` unregisters approval and child coverage | Reload; no page control |
| `mode` | string | `"rules"` | `rules` / `off`; off leaves handling to the host | Save |
| `tools` | string[] | `[]` | At most 256 unique nonempty names; empty covers every escalation tool | Save |
| `allowEscalationTo` | string | `"danger-full-access"` | `workspace-write` / `danger-full-access` | Save |
| `unknownSubject` | string | `"reject"` | `reject` / `review`; review includes actual missing-input markers | Save |
| `fallback` | string | `"reject"` | `reject` / `ask`; human fallback only for main and forked sessions | Save |
| `denyPatterns` | string[] | `[]` | At most 64 rules, 256 characters each, 16384 UTF-8 bytes total; empty adds no custom rules | Save |
| `trigger.presets` | string[] | `["auto-approve"]` | At most 64 IDs; empty matches no known preset | Save |
| `trigger.unknown` | string | `"skip"` | `skip` / `review` | Save |
| `trigger.subagents` | string | `"review"` | `review` / `skip`; covered agents have no human fallback | Save |
| `trigger.auditEverySkip` | boolean | `false` | `false` aggregates repeated skips by session and reason | Save |
| `human.timeoutMs` | integer | `300000` | Milliseconds; also constrains cards during review. Zero hides early-answer cards and immediately rejects manual handoff, but does not stop automatic review | Save |
| `human.timeoutFrom` | string | `"request"` | `request` counts from entry; `handoff` from manual handoff | Save |

### 5.2 Models and the overall deadline

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `reviewer.model` | string or ModelChoice | `""` | `provider/model` or `{model, effort}`; empty follows the acting model when falling to the global layer | Save |
| `reviewer.parentModelRules` | object[] | `[]` | At most 64 rows: `match{provider,model}`, `target{provider,model}`, optional `effort` | Save |
| `reviewer.byParentModel` | object | `{}` | At most 64 legacy entries with ModelChoice values; not automatically rewritten | Legacy-row Save / host apply |
| `reviewer.timeoutMs` | integer | `180000` | Milliseconds; `0` times out without starting a model attempt | Save |
| `reviewer.maxTokens` | integer | `0` | Output-token override; `0` sends no approval-specific cap, leaving host adapter/provider defaults | Save |
| `reviewer.temperature` | number | Unspecified | Finite `[0,2]`; omitted means not sent, and `0` is valid | Save |
| `reviewer.interpreterHints` | boolean | `true` | `false` removes extra interpreter hints, not base judgment or H1–H3 | Save |

Preparation, history/file investigation, multi-round model calls, change checks, and at most an initial attempt plus one retry share one overall deadline. There is no separate tool-round cap or uniform five-second tool deadline. Recoverable network/stream failures may retry within the remainder. Clear configuration errors, known truncation, actual quota exhaustion, and parse failure do not add attempts. Internal retries do not switch providers after binding.

Input is organized for the model's actual context window with room for the answer. Reasoning can consume a small output cap before a conclusion. Tokens, estimated bytes, time, and cost are not interchangeable. Current defects in trimming, route snapshots, and cancellation should not be addressed by per-case budget increases or endless resubmission.

<a id="interpreter-hints"></a>
Interpreter hints help check assignments, path expansion, directory changes, and continuation after errors. For example, PowerShell `$HOME` is a read-only automatic variable, so assignment intent does not establish the actual target. Hints are not a safety proof. Disabling them removes extra reminders only. Keep destructive actions requiring human inspection outside automatic approval.

### 5.3 Concurrency and queues

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `concurrency.max` | integer | `2` | Global execution slots; `0` supplies no slots | Save |
| `concurrency.perSession` | integer | `1` | Per-session slots; `0` starts no review for that session | Save |
| `concurrency.models` | object[] | `[]` | At most 32 unique `{provider, model, max}` rows; unlisted routes have no extra cap; `max=0` supplies no route slots | Save |
| `concurrency.queueMax` | integer | `8` | Global waiting capacity; `0` allows no waiting, but immediately runnable requests can start | Save |
| `concurrency.queueTimeoutMs` | integer | `30000` | Milliseconds; `0` expires immediately if queueing is needed | Save |
| `concurrency.queueCountsTowardReview` | boolean | `false` | False times queueing separately; true includes it in review time | Save |

All three slot limits must allow execution. The queue limit and review budget compete; whichever expires first ends waiting. Overall-budget exhaustion while queued is an assembly timeout identified as occurring in the queue. Waiting is not a safety verdict. Tightening does not preempt; loosening rechecks the queue. Real background exit and route accounting still have implementation/verification gaps. Cumulative-error cooldown is retired, with no Clear cooldown action.

### 5.4 Notices, audit, and records

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `ui.humanCardDuringReview` | boolean | `true` | False shows a card only on actual manual handoff | Save |
| `ui.inject` | string | `"all"` | All notifies allows, denials, timeout, failure; reject omits allows; off omits notices | Save |
| `ui.injectMaxBytes` | integer | `2048` | UTF-8 bytes per notice; `0` does not trim | Save |
| `ui.trace.ownView` | boolean | `true` | Plugin record-view switch | Save |
| `ui.trace.turnSummary` | boolean | `true` | Timing comparison, not a guarantee that business-tool execution time is linked | Save |
| `ui.trace.legacyRow` | boolean | `false` | Optional approximate trajectory row, not a native host event | Save |
| `ui.trace.capture` | string | `"summary"` | Off keeps basic outcomes; summary adds summaries; full adds actually captured text | Save |
| `ui.trace.maxRecords` | integer | `200` | List read-back window; zero hides historical list, does not delete disk data, and is not a memory cap | Save |
| `ui.trace.maxBytes` | integer | `8192` | UTF-8 bytes per detail field; zero does not trim or change stored text | Save |
| `ui.trace.diskKeepSessions` | integer | `0` | Finished-session file retention; zero disables this cleanup dimension | Save |
| `ui.trace.diskMaxBytes` | integer | `0` | Total disk-byte retention; zero disables this cleanup dimension | Save |
| `audit.enabled` | boolean | `true` | Disabling audit does not disable records or notices | Reload; no page control |
| `audit.includePrompt` | boolean | `false` | Extra prompt audit, still subject to output processing and line length | Reload; no page control |
| `audit.includeRaw` | boolean | `false` | Extra raw-response audit, still subject to output processing and line length | Reload; no page control |
| `audit.maxLineBytes` | integer | `4096` | UTF-8 bytes per audit line; zero does not trim | Reload; no page control |
| `context.redactPatterns` | string[] | Six bundled rules | Audit/notice/record outputs only; custom replaces defaults, empty means no processing; at most 64 rules, 256 characters each, 16384 UTF-8 bytes total | Reload; no page control |

Both disk dimensions default to zero: **records are not automatically deleted and disk usage grows**. Nonzero cleanup currently has a renewed-write race and may not converge after protection expires. Retention is not a backup. Lower capture, a hidden view, or a shorter list does not delete old files.

### 5.5 Language and migration

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `language.ui` | string | `"auto"` | Auto follows host, or zh/en; custom names are preserved | Save |
| `language.agent` | string | `"en"` | zh/en for prompts, policies, tool descriptions, and notices | Save; later reviews |
| `migration.dataSendingAccepted` | string | `""` | At most 128 characters; only exact `c71519d:data-sending-v1` accepts the deployment change | Reload; no page control |

The switches are independent. Model names, technical IDs, protocols, tool results, and original user text are preserved. The host preset name has one string and may remain Chinese; the plugin settings' default name and description follow plugin UI language.

<a id="results"></a>
## 6. Cards, outcomes, and new requests

The card appears above the input with the action, request reason, stage, countdown, and Reject / Allow once. Long previews can expand, but **the server currently truncates command text first, so expansion cannot guarantee the full command**. Do not approve an unreadable high-risk command based on its shortened card.

Main and forked sessions can answer during review by default. `fallback=ask` controls manual fallback after unsuccessful review, not mandatory human confirmation before every automatic allow. Delegated agents have no fallback. Mandatory and custom-rule hits precede answerable cards and cannot be overridden by a human.

Enter activates a focused button; elsewhere on the card outside inputs/buttons it means Allow once, and Esc means Reject. Enter in the composer still follows host sending behavior. The message queue differs from the review-request queue. The plugin does not change queue/steer preference. Cards should preserve drafts and focus; full H7 interaction remains incompletely verified.

Closing, refreshing, or disconnecting does not cancel approval or reset time. A first-read failure shows an error; refresh failure keeps old content, marks it stale, and disables answers. Recovery reads actual state.

`human.timeoutMs` affects both early answers during review and later manual fallback. With `timeoutFrom=request`, time counts from request entry and the early-answer window can expire; that disables the human card without ending model review early. Actual manual handoff uses only the remainder and rejects if it is already exhausted. With `timeoutFrom=handoff`, manual fallback timing does not start during review; it starts at actual handoff. A zero human timeout hides the card during review and immediately rejects manual handoff, while automatic review continues under its own deadline.

| Outcome / cause | Meaning and next action |
| --- | --- |
| `allowed-once` | One operation only; inspect its actual tool result for execution success |
| Rule hit | No model call; neither model nor human can override. Remove incidental text or choose a materially safer action before requesting again |
| Above ceiling / unknown action | Check needed permission, actual arguments, and cwd; correct before a new request rather than blindly broadening scope |
| Model safety denial | Inspect the risk. Use a materially safer alternative or obtain informed authorization where policy permits; do not bypass H1–H3 or critical-risk prohibitions |
| Timeout / failure / invalid conclusion | Review did not finish, not a danger verdict. Check the actual stage, model, and configuration; a new request can follow recovery. Stop repeated requests for persistent failures |
| Incomplete change recheck | Old allow is not adopted; this candidate may repeatedly count an unchanged queued message. Check actual inputs and current issues |
| Waiting for a human | Not a final denial; decide on a still-answerable card before expiry |
| `cancelled` | Original request cancelled, without a danger verdict; late results cannot reverse it |
| Plugin stopped | In-flight work ends for that reason, not as a user denial. Handle tasks safely before disabling |

An approval settles once. Settings changes, stale clicks, and late model results cannot change it. For mandatory human review, stop takeover and confirm the chosen host preset actually supplies a human response channel.

<a id="command-checks"></a>
### H1–H3 and custom text rules

H1–H3 are always active during covered escalations and cannot be separately disabled. They inspect command text:

- H1: PowerShell deletion commands and aliases with `-Recurse` or unambiguous abbreviations; POSIX `rm` with both recursion and force; CMD `del /f`, `erase /f`, `rd /s /q`, `rmdir /s /q`. `rm -r` and `git rm -r` also match the overlapping PowerShell text form.
- H2: Forced or recursive deletion with a variable, command substitution, other runtime-evaluated target, or no target. A prior literal assignment does not exempt a variable target. Pure `*`/`?` wildcards do not alone trigger H2; if H1 does not match, the model checks scope.
- H3: `mshta` or `rundll32 url.dll,FileProtocolHandler` with an http(s) URL. Ordinary `Start-Process`/`explorer` URL opening is not automatically H3, but external-transfer risk is still reviewed.

A separate explanatory field is outside these command checks, but quotes, search strings, and commit messages within command text can match. Unextractable deep wrappers, obfuscation, and program bodies are marked unchecked rather than guaranteed caught. Program-level `run_code` requests go to model review; direct program effects do not receive the same shell-text protection. A non-match is not a safety proof.

`denyPatterns` scans string argument values to depth 8, at most 4096 strings and 1 MiB of text; excess is marked incomplete. Plain regexes ignore case. `/source/flags` accepts i/m/s/u/g/y; unsupported flags fail saving. Global matching state is not reused between strings; y starts at each string's beginning. Matching uses a separate worker, up to 500 ms and no more than this review's remaining time. Failure/incompletion differs from a hit; **current behavior does not directly deny or guarantee complete custom-rule checking on such failure**. An empty list disables custom rules only. Syntax validation does not prove arbitrary regex complexity safe.

<a id="evidence-records"></a>
## 7. Data, read-only investigation, and records

### 7.1 What reaches the model

Actual arguments are submitted separately from sampled context. Relevant user/developer/instruction-file material and host answers, task background, recent execution, and compaction summaries retain source categories. Assistants, tool results, skills, and pending arguments cannot independently grant authorization. Persistent tasks need no quote-registration, coverage proof, or original-file digest credential.

The reviewer may use `history_search` and `history_page` for the current session and host-related task sources, not unrelated sessions. The initial window is not all readable history, and no matches does not establish no restrictions. Current handling of foreground question answers, trimming, and upstream changes is defective.

Local tools are `read_file`, `file_info`, `list_dir`, `search_files`, and `find_files`. They call host read interfaces only, providing no shell, writes, investigation network, escalation, or further delegation. Provider communication belongs to review, not tool network access. Scope follows host permissions, without a plugin sensitive-name blacklist or extra-directory whitelist. Readability is not a reason to traverse all private material.

| Tool | Current fixed boundary |
| --- | --- |
| `read_file` | UTF-8 byte window, at most 65536 bytes per call, continued with nextOffset; binary status is explicit |
| `file_info` | Type, link status, and available host metadata; no execution |
| `list_dir` | One level, at most 200 entries; no general continuation, so narrow the directory |
| `search_files` | Literal, case-insensitive by default; depth 8, 500 files, 1 MiB/file, 16 MiB total, 200 hits |
| `find_files` | Simple wildcard; depth 16, 200 results, 20000 traversed entries |

These are per-call return/processing boundaries, not layered denial budgets. Search does not follow link directories; host permissions still govern reads. Incomplete work, failure, cancellation, and unread scope are reported. Relative paths require a known operation cwd, not the plugin process directory. Process state, Git index, and other non-file state lack full investigation support; non-Windows and real 8.3 aliases remain unverified.

### 7.2 Read records correctly

Open Review records in the session that produced the approval. Check final outcome before model conclusion, source, reason, and actual model. A model allow is not final approval; do not infer a final outcome missing from an old record. Missing risk, authorization, or rationale should be marked not provided, never inferred from the result.

Records separate assembly, queue, model, investigation tools, and human wait. `toolMs` **means investigation tools inside approval only**. This version does not record the execution time of the approved business tool; do not call it that or add overlapping phases as if disjoint. Usage is retained only when obtained, and cost needs provider reconciliation.

- Off still retains basic approval outcomes; it does not prohibit all storage.
- Default summary retains reasons, sources, and investigation summaries, potentially including commands and private text.
- Full adds actually obtained prompt, input, returned reasoning, and raw response. Reasoning text is not complete internal thought or proof of correctness.
- Full cannot reconstruct old missing data. Reduced capture does not delete old data. New views may omit retired fields while preserving original files.
- Current default investigation summaries can omit search truncation, skipped categories, and unread scope, leaving only the tool and ok. Neither ok nor no matches establishes a complete search; check necessary scope separately (ISS-549).

<a id="trace-redaction-limits"></a>
Audit, notices, and records still process sensitive output before trimming, independently of model input. However, **current in-memory records and detail RPC can retain text that output rules should mask; a masked disk copy does not establish a safe live view**. Do not rely on the record view to hide secrets. Restrict local access and manually inspect screenshots, summaries, logs, and backups before sharing. Deleting local records cannot retract credentials already sent to a provider.

A first-read failure should not appear empty; refresh failure keeps and labels old results. Partial reads identify a gap. Failed writes surviving in memory are not persistence and may disappear on stop/restart. Save needed visible information safely before reporting, rather than deleting files to “repair” them.

### 7.3 Data locations, retention, and recovery

Runtime data is under `$DSH_HOME/approve-for-me/` (`~/.dsh/approve-for-me/` when unset): session-models.json holds choices, reviews/ holds per-session JSONL, install-state.json holds migration and delegation-display state, and audit.log holds a private audit copy. Uninstall preserves these by default.

Session choices allow at most 200 entries. Capacity rejects new sessions rather than silently evicting existing choices. Before saving over corrupt state, the original is backed up completely to session-models-backups/ (latest three kept), then an empty table is rebuilt. Old choices need resetting. Backup failure leaves the original untouched. Backups can be sensitive and are not model input.

Read-back window, detail trimming, and disk retention are separate. A default 200-row list caps neither disk nor memory; the current record cache keeps growing. Both disk zero values disable cleanup, while nonzero cleanup has a renewed-write race. Back up for retention, do not share record directories between instances, and do not clear history as a normal-task workaround.

Audit also goes to host stderr, with the latest 512 lines in memory. Disk audit.log rotates at 2 MiB with two older files, at most 6 MiB total. These are not reviews/ retention limits. Audit failure or a full queue degrades logging without changing approval. A clipped log is not complete input. Fixed log sizes do not establish resource control for the whole plugin, given current record-memory and cancellation defects.

<a id="troubleshooting"></a>
## 8. Troubleshooting

| Symptom | Check and action |
| --- | --- |
| Settings, preset, or client missing | Exact host, full plugin version, enabled state; restart/refresh safely and inspect loading errors, not admission exemptions |
| Migration pending; host handles approval | Read the data-sending change, accept explicitly in settings/configuration or keep the old version; do not blindly enter a baseline |
| Saving fails / read-only | Local loopback access and invalid fields; retain drafts, correct, then save. For loading failure, administrator backs up and repairs configuration |
| Model unavailable | Selection layer, actual fallback, and credentials; internal-slash IDs have a current defect, not a reason to switch providers blindly |
| Two allows fail with the same queued input | Known candidate defect; do not resubmit endlessly. Use a host flow with a human answerer |
| Child continues after root preset/revocation change | Stop takeover and confirm cancellation/settlement, rather than relying on the root label or a message as an emergency stop |
| No local evidence | FS_*/CWD_UNKNOWN/timeout/cancellation and host permissions; do not reinstall the old reader or broaden permissions to bypass a failure |
| Empty, failed, or missing records | Distinguish no approval, hidden window, read/write failure, and cleanup; preserve evidence before changing files |
| Missing permission row / unknown preset | Restore a valid standard default or configuration backup, then handle only plugin entries below |

Report through [project issues](<https://github.com/MC5Spear/dsh-approve-for-me/issues>) with full version, source revision or archive checksum, host/Node/platform, reproduction steps, sanitized configuration, and related audit lines or screenshots. Remove keys, private paths, conversation text, and token-bearing URLs. Do not reproduce with real secrets or destructive actions.

<a id="uninstall"></a>
## 9. Disable, uninstall, and recover

1. Save `mode=off` and handle in-flight requests. Changing mode alone is not cancellation of an existing review.
2. Back up profile user configuration and required plugin data.
3. Switch the default and active sessions to a standard preset such as workspace-write. Handle default references before deleting plugin presets.
4. Disable through host plugin management, or uninstall the target profile (`web` below):

```powershell
dsh plugin --profile web remove dsh-approve-for-me
```

Restart safely and refresh. Confirm the plugin has exited, standard presets remain, and ordinary sessions work. Disabling/removal ends in-flight review and manual waiting while preserving runtime data by default. Cancellation cleanup is defective; a disappeared card does not prove every background resource exited.

The host may save a whole preset-table snapshot in user configuration. A retained auto-approve entry after removal has no plugin review and follows the retained host configuration; custom values need not equal a standard preset. A default pointing to a deleted entry may make permission settings unreadable. Restore the backup or select an existing standard default first.

For manual cleanup, stop the host or establish that no settings writes are occurring. Locate profiles/<profile-name>/cordis.patch.yml and remove only auto-approve and its child lines under the permission row's config.presets. Preserve other presets, defaults, and unrelated rows. Load safely and check; restore backups on failure rather than deleting the whole file.

Reinstallation can read retained data, not recover records never persisted or already cleaned. To erase plugin data, stop every host using it and back it up, then delete only `$DSH_HOME/approve-for-me/`. This loses records, choices, and migration state; reinstallation may ask for migration acceptance again.

## License

See the [MIT license](<../LICENSE>), [third-party notices](<../NOTICE>), and [Apache-2.0 license](<../LICENSES/Apache-2.0.txt>).
