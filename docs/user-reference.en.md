# User reference

[中文](<user-reference.md>) · [English home](<../README.en.md>)

This reference describes `0.2.2-alpha.6+dsh.0.2.1-rc`. **This alpha is for isolated testing on Windows only. Do not use it for everyday automatic approval.** Record the full revision or archive checksum for installation, reproduction, and rollback. Before enabling the plugin, read the [usage limits](<#known-issues>) and [current issues (Chinese)](<issues.md>). See the [changelog](<../CHANGELOG.en.md>) for version changes.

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

The [network-share setting](<#shared-drive-reads>) controls the reviewer's own file lookups, not what DSH loads into the conversation. If DSH has already loaded project instructions from a share, relevant passages may still be sent to the review model. If that material must not reach the selected model, use a workspace that does not load those instructions or a standard preset outside the plugin’s approval scope. On non-Windows platforms, the setting does not yet prevent the reviewer from reading mounted network directories.

Use synthetic data in an isolated environment that restricts file, process, and network access. Creating a new session or changing `DSH_HOME` does not change the host's read permissions. See [current issues (Chinese)](<issues.md>) for other limits and pending checks.

### New messages and cancellation

Review uses conversation material that had entered the task context when DSH received the escalation request. If the request-time position cannot be verified, the reviewer reports the missing history rather than filling it with newer messages. Queued messages are not used for the current review. After DSH processes a later message, its restrictions apply to relevant subsequent requests. The reviewer can still check the current state of files and processes.

**Sending a message is not an emergency stop.** To stop an unsettled approval, select Reject on a card that still accepts answers, or use a host action that actually cancels the original tool request and confirm cancellation. Closing or refreshing the page, or disconnecting, does not cancel server-side approval. A late message cannot retract an already settled allow. Keep actions that require a human decision every time outside this plugin's coverage, using a host flow with an actual human answerer.

<a id="installation"></a>
## 1. Install, update, and confirm

### 1.1 Version and environment

| Component | Current requirement |
| --- | --- |
| Plugin | `0.2.2-alpha.6+dsh.0.2.1-rc` |
| Host | Declared range: DSH `0.2.1-rc.1` through `0.2.1-rc.5`. Web loading and basic review were observed on all five RCs. The real-model comparison of share reads on and off was on rc.5 only; see [current issues (Chinese)](<issues.md>) |
| Node.js | Plugin declaration: `>=20`; host dependency requirements also apply |
| Installer | pnpm; check with `corepack pnpm --version` |
| Local file investigation | Uses the host file service, not a plugin-specific Windows handle layer or `koffi` |

`+dsh.0.2.1-rc` identifies the compatibility line. It is build metadata, not another prerelease suffix, and does not affect normal semver precedence. Later RCs need updated declarations and separate verification; version exemptions do not replace adaptation. This candidate does not declare support for `0.2.0`, final `0.2.1`, or `0.2.2`.

`@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-typert-protocol`, `@deepseek-ai/dsh-llm-deepseek`, and `@deepseek-ai/dsh-launch-environment` must match the host RC and come from the same installation tree. The package also declares `@deepseek-ai/dsh-anonymous-user-id` for the same RC range and `@deepseek-ai/cordis` for `~4.0.4`. Do not install a second, mismatched set of host interfaces. Normal loading does not establish Desktop, non-Windows, or complete path-alias verification.

### 1.2 Install from GitHub

In an isolated Windows environment, use the commands below to install from the [GitHub alpha branch](<https://github.com/MC5Spear/dsh-approve-for-me/tree/adapt/dsh-0.2.1-alpha>). On other platforms, the reviewer can still read mounted network directories and send relevant content to the selected review model even when share reads are off. The earlier build with the same version number has no network-share setting; use the installed commit or archive checksum to distinguish the builds.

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
4. Confirm ordinary sessions work first. Try approvals with synthetic data only if the environment meets the isolation conditions above. Check the final approval, actual model, record, and tool result separately. An allow is not execution success.

For loading failures, keep versions and sanitized errors and use a matching artifact, rather than bypassing admission. Retain the old package and configuration backup. Stop takeover before rolling back and check old configuration semantics; do not apply retired new-version fields blindly to the old version.

<a id="migration"></a>
## 2. Upgrade from the old approval core

This version changes how review material is sent and how some legacy usage limits apply. The following old mechanisms no longer participate: review-data redaction and withholding, raw-text send confirmations, the cross-turn authorization switch, sensitive-name blacklists and extra-directory grants, tool-round limits and uniform per-tool deadlines, cumulative cooldown, and layered capture/scan/backfill/model-byte denial budgets. Old fields are used for migration detection only. Settings no longer show their controls, and the plugin does not rewrite user configuration. Applying a complete host configuration can retain those fields, but only effective fields are validated and used. A successful save does not restore a retired mechanism.

Model and session choices, explicit temperatures, languages, notices, manual approval, concurrency, and applicable record settings should remain in effect. This candidate reads legacy `{model: "provider/model", max}` rows by separating the provider and the full model ID. It preserves `max`, including `0`, without rewriting the file just because it was read. Persistent authorization follows the task, target, conditions, and side effects; a turn or compaction does not expire it. “This operation only,” “this turn only,” and later revocations still apply. Each operation is reviewed separately.

### Handle upgrade changes that affect use

Until the required decisions are accepted, DSH handles approvals. The plugin neither sends review material nor changes the approval policy of newly delegated agents. DSH does not apply the plugin’s old text denial rules. In a session that would otherwise use automatic approval, choose **Open plugin settings** to review the changes.

- **Data sending.** Decide whether review material can be sent without the plugin’s former masking or per-request confirmation.
- **Individual legacy choices.** If the old `tools` list is nonempty, accept that it no longer limits which tools are reviewed. If the old `denyPatterns` list is nonempty, accept that actions it blocked may now be allowed by the model. The page shows the number of entries, not the old names or rule text. Review each applicable item separately. An empty or unset list does not add a decision. Other retired limits or data choices may also require confirmation.

In settings, review the effects, check each applicable item, and choose **Accept the changes above**. To keep working with DSH approvals, choose **Decide later** and return to the session. When acceptance is saved, the list is removed from the settings page. The accepting decision is stored in plugin state; the plugin does not rewrite the old YAML settings. The request-time cutoff and the narrower process-argument reading rules do not require extra confirmation.

For deployment, put both kinds of acceptance in the plugin’s configuration when migration is pending and the data-sending decision has not already been saved. This example applies only to an upgrade that detected nonempty old `tools` and `denyPatterns` lists and whose operator has reviewed both effects and the data-sending change. Merge it into the existing plugin `config`; do not replace the profile:

```yaml
migration:
  dataSendingAccepted: 'c71519d:data-sending-v1'
  acceptedChoices:
    - tools
    - denyPatterns
```

List only detected legacy field names whose changes have been accepted, then apply or reload the host configuration. The baseline alone does not accept individual choices; the list alone does not accept data sending. An empty or non-string entry invalidates the list. A fresh installation with no detected legacy choices does not require migration acceptance. Neither type of acceptance authorizes the underlying operation.

The default `reviewer.timeoutMs` is `180000` ms; valid explicit values stay in effect. `0` still expires immediately, not an unlimited deadline. If an old per-tool deadline was shorter than the overall deadline, including `0` where it imposed a stricter limit, or you had an explicit tool-round cap, review the effects of retiring those limits. Old single-file rotation no longer applies. The disk-retention defaults are `0/0`: no automatic cleanup.

<a id="coverage"></a>
## 3. Choose coverage

Defaults are `enabled=true`, `mode=rules`, and `trigger.presets=['auto-approve']`. Installation does not select that preset as the host default. Its default sandbox and `ask` policy match `workspace-write`; the plugin handles matching escalations.

- All tools that request a sandbox escalation within the other coverage conditions are eligible for review.
- `trigger.presets=[]` matches no known preset.
- Unknown presets default to `trigger.unknown=skip`, leaving them to the host; `review` continues review.
- `allowEscalationTo` is the highest target that may be reviewed and allowed, not permission for everything below it.
- `mode=off` stops new takeover. `enabled=false` requires host reload to unregister. Requests not dispatched under the host's `never` policy are invisible to the plugin.

For headless or CI runs using `workspace-write`, the default does not cover escalations. If an isolated test must use this preset, explicitly add `workspace-write` to `trigger.presets` without removing any presets you still need, and ensure DSH uses an approval policy that dispatches requests. Without a human answerer, an uncovered request remains denied; `fallback=ask` does not create a human channel.

### Delegation and forks

Multi-level delegation is covered according to the root session’s preset. A parent assignment describes the work but does not itself grant user authorization. Covered delegated agents have no human fallback; `fallback=ask` does not show a card for them.

An ordinary fork uses its own preset and keeps the human approval channel. It uses the history the host says it inherited; the parent session ID alone does not grant access to later parent messages. Delegation started from a fork uses that fork as its root. Real-host fork, delegation, and recovery checks are not complete. With `mode=off`, newly created delegated agents are left untouched. To disable the plugin, handle in-flight requests first and then confirm the actual presets and policies through the host.

Stopping coverage does not undo an approval policy already written to a child. Other host answerers handle later requests; no answerer never means automatic permission. Accepting migration or reenabling the plugin does not guarantee retroactive coverage of existing children. Confirm coverage before creating a task that needs it.

<a id="settings"></a>
## 4. Settings and models

### 4.1 Edit, save, and reset

Open Plugins → Installed → this package's details. Default reviewer and effort, review deadline, and unsuccessful-review handling are visible first. Seven other groups start collapsed; Save remains outside them. Mouse or keyboard Help expands explanations without changing drafts.

Saving requires host-local loopback access (`127.0.0.1` or `localhost`). Use local management or administrator configuration when a remote entry is read-only. Edit the draft, check errors and seconds readouts, then save and confirm effective values. Failed saves retain drafts; leaving discards unsaved edits. Save is disabled with no changes, invalid input, or a save in progress.

Custom setting means a user override, even when equal to the default. Restore default only stages removal and still needs Save. Read back to confirm inheritance was restored. If the host writes the inherited value back as a user override, the page reports an incomplete reset; an administrator can back up and remove only that field. Do not delete the whole configuration. There is no reset-all action.

Except for fields marked Reload below, saving affects later requests; in-flight requests keep their bound model, deadline, and rules. Increasing shared capacity wakes the queue. Decreasing it neither preempts work nor resets deadlines. The interface uses the current display language. Active validation rejects invalid effective settings, but behavior differs during reload and across configuration paths. Correct a rejected draft before saving. If the plugin fails to load after a configuration change, check the DSH startup log for the cause and restore valid settings before relying on it.

Administrators manage fields without controls through the target profile's user configuration, normally `profiles/<profile-name>/cordis.patch.yml` under the host data directory. Back up and avoid concurrent settings writes. This shows one row, not a whole-file replacement:

```yaml
- id: approve-for-me
  name: dsh-approve-for-me
  config:
    mode: off
```

<a id="models"></a>
### 4.2 Select a reviewer

Save a global default in settings. The session input's reviewer control saves a choice for that session automatically; clearing restores inheritance. Visibility depends on eligibility for later takeover, so the control may appear before any message or pending request. Its presence does not mean an action was approved. Selection follows **session choice → acting-model mapping → global default**. An unavailable upper choice goes directly to the global default, not another mapping. An empty global default makes an independent call to the acting assistant's model; a configured but unavailable global default is a failure, not a reason to choose an arbitrary model.

The session control normally shows the resolved reviewer and fallback reason. If that session would use the plugin but upgrade decisions are pending, it may offer a link to settings. A catalog entry does not prove availability. For a particular approval, check whether a review call was made, then look up the recorded reviewer. A rule denial, startup fault, or timeout can occur without sending material; a resolved route is not evidence of a transfer.

Use `provider/model` references: the first slash separates provider; later slashes remain part of the complete model ID. Unspecified effort uses `low` when supported, otherwise the provider default. Unsupported explicit effort is omitted with a reason. Unspecified temperature is omitted; explicit finite `[0,2]`, including `0`, is passed unchanged. A provider rejection needs a corrected choice, not a silent replacement value. The earlier public package's internal-slash defect has targeted changes; its old failure does not establish provider incompatibility.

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

Defaults apply to omitted fields only. Integers are non-negative safe integers, `0–9007199254740991`; milliseconds are further limited to `0–2147483647`. Save applies settings-page changes to subsequent requests. Reload means applying or reloading host configuration. See each field for zero and empty values, and [settings](<#settings>) for how to handle save and reload failures.

### 5.1 Coverage and human handling

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `enabled` | boolean | `true` | `false` unregisters approval and child coverage | Reload; no page control |
| `mode` | string | `"rules"` | `rules` / `off`; off leaves handling to the host | Save |
| `allowEscalationTo` | string | `"danger-full-access"` | `workspace-write` / `danger-full-access` | Save |
| `unknownSubject` | string | `"reject"` | `reject` / `review`; review includes actual missing-input markers | Save |
| `fallback` | string | `"reject"` | `reject` / `ask`; human fallback only for main and forked sessions | Save |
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
| `reviewer.allowShareReads` | boolean | `false` | `true` lets the Windows reviewer look up shares DSH can read when needed; see [network shares](<#shared-drive-reads>) | Save |

Preparation, investigation, model calls, and at most one retry share the overall deadline. The plugin still checks cancellation and the deadline before allowing an action; see [new messages and cancellation](<#new-messages-and-cancellation>). There is no separate tool-round cap or uniform five-second tool deadline. Recoverable network/stream failures may retry within the remainder. Clear configuration errors, known truncation, actual quota exhaustion, and parse failure do not add attempts. Internal retries do not switch providers after binding.

Before every call, the plugin estimates the input and trims older investigation results first if needed. A long action preview or accumulated evidence can still exceed the window. When assembly fails, check what was omitted instead of repeatedly resubmitting. A small output cap can also be spent on reasoning before the model reaches a conclusion. Check time, estimated bytes, tokens, and cost separately. Catalog resolution observes cancellation and deadlines; settlement does not prove background work has exited.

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

The six default `context.redactPatterns` categories cover `sk-` keys, Bearer values, password/token/API-key key-value text, private-key blocks, authentication headers, and usernames/passwords in URLs. A custom list replaces rather than extends these rules; an empty list disables this processing. Text patterns can miss secrets or mask ordinary text and are not comprehensive data identification or privacy protection.

Both disk dimensions default to zero: **records are not automatically deleted and disk usage grows**. Nonzero cleanup now rechecks before deletion and after protection expires, but real write interleaving, capacity, and reload recovery are not fully verified. Retention is not a backup. Lower capture, a hidden view, or a shorter list does not delete old files.

### 5.5 Language and migration

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `language.ui` | string | `"auto"` | Auto follows host, or zh/en; custom names are preserved | Save |
| `language.agent` | string | `"en"` | zh/en for prompts, policies, tool descriptions, and notices | Save; later reviews |
| `migration.dataSendingAccepted` | string | `""` | At most 128 characters; only exact `c71519d:data-sending-v1` accepts the deployment change | Reload; no page control |

`migration.acceptedChoices` is a deployment setting, not an ordinary settings control. It takes an array of strings and defaults to `[]`, meaning no individual legacy changes are accepted by deployment. It matches only detected incompatible fields not covered by the data-sending baseline. Apply or reload host configuration for it to take effect. See [migration](<#migration>).

The switches are independent. Model names, technical IDs, protocols, tool results, and original user text are preserved. The host preset name has one string and may remain Chinese; the plugin settings' default name and description follow plugin UI language.

<a id="results"></a>
## 6. Cards, outcomes, and new requests

The card appears above the input with the action, request reason, stage, countdown, and Reject / Allow once. Long text can expand by requesting the full action for this approval. Preview-only, loading, read failure, no command text, and temporarily unavailable text are separate states; `not-found` does not establish that approval ended. Live-page expansion and keyboard-focus combinations are not fully verified. Do not approve a high-risk action whose full contents cannot be checked. Stopping instructions are under Help, without the old fixed-material statement on pending cards.

Main and forked sessions can answer during review by default. `fallback=ask` controls manual fallback after unsuccessful review, not mandatory human confirmation before every automatic allow. Delegated agents have no fallback. H1–H3 rule hits precede answerable cards and cannot be overridden by a human.

Enter activates a focused button; elsewhere on the card outside inputs/buttons it means Allow once, and Esc means Reject. Enter in the composer still follows host sending behavior. The message queue differs from the review-request queue. The plugin does not change queue/steer preference. Cards should preserve drafts and focus; full H7 interaction remains incompletely verified.

Closing, refreshing, or disconnecting does not cancel approval or reset the timer. A first-read failure shows an error. When a refresh reports a failure, the old card is marked stale, its countdown is hidden, and it stops accepting answers. That does not mean the server settled the approval. Check the actual status and outcome after reconnecting. If the card still does not accept answers, do not assume your answer was recorded. To stop the action, cancel the original request in DSH and check the outcome.

`human.timeoutMs` affects both early answers during review and later manual fallback. With `timeoutFrom=request`, time counts from request entry and the early-answer window can expire; that disables the human card without ending model review early. Actual manual handoff uses only the remainder and rejects if it is already exhausted. With `timeoutFrom=handoff`, manual fallback timing does not start during review; it starts at actual handoff. A zero human timeout hides the card during review and immediately rejects manual handoff, while automatic review continues under its own deadline.

| Outcome / cause | Meaning and next action |
| --- | --- |
| `allowed-once` | One operation only; inspect its actual tool result for execution success |
| Rule hit | No model call; neither model nor human can override. Remove incidental text or choose a materially safer action before requesting again |
| Above ceiling / unknown action | Check needed permission, actual arguments, and cwd; correct before a new request rather than blindly broadening scope |
| Model did not approve | Distinguish identified risk, authorization outside scope, missing facts, and no reported reason; missing information is not a danger verdict or a user prohibition. For a safety denial, use a materially safer alternative or obtain informed authorization where policy permits; do not bypass H1–H3 or critical-risk prohibitions |
| Timeout / failure / invalid conclusion | Review did not finish, not a danger verdict. Check the actual stage, model, and configuration; a new request can follow recovery. Stop repeated requests for persistent failures |
| Relevant source unavailable | Check the record for missing material and unread ranges. Later messages do not trigger another review. To stop this request, reject on a card that still accepts answers or cancel through DSH, then confirm the outcome |
| Waiting for a human | Not a final denial; decide on a still-answerable card before expiry |
| `cancelled` | Original request cancelled, without a danger verdict; late results cannot reverse it |
| Plugin stopped | In-flight work ends for that reason, not as a user denial. Handle tasks safely before disabling |

An approval settles once. Settings changes, stale clicks, and late model results cannot change it. For mandatory human review, stop takeover and confirm the chosen host preset actually supplies a human response channel.

<a id="command-checks"></a>
### H1–H3 mandatory checks

H1–H3 are always active during covered escalations and cannot be separately disabled. They inspect command text:

- H1: PowerShell deletion commands and aliases with `-Recurse` or unambiguous abbreviations; POSIX `rm` with both recursion and force; CMD `del /f`, `erase /f`, `rd /s /q`, `rmdir /s /q`. `rm -r` and `git rm -r` also match the overlapping PowerShell text form.
- H2: Forced or recursive deletion with a variable, command substitution, other runtime-evaluated target, or no target. A prior literal assignment does not exempt a variable target. Pure `*`/`?` wildcards do not alone trigger H2; if H1 does not match, the model checks scope.
- H3: `mshta` or `rundll32 url.dll,FileProtocolHandler` with an http(s) URL. Ordinary `Start-Process`/`explorer` URL opening is not automatically H3, but external-transfer risk is still reviewed.

A separate explanatory field is outside these command checks, but quotes, search strings, and commit messages within command text can match. Unextractable deep wrappers, obfuscation, and program bodies are marked unchecked rather than guaranteed caught. Program-level `run_code` requests go to model review; direct program effects do not receive the same shell-text protection. A non-match is not a safety proof.

Custom text denial rules (`denyPatterns`) no longer take effect. Old records can still identify “Custom rule” as the reason for a past decision. Review the impact before [accepting an upgrade](<#migration>); removing this setting does not change H1–H3.

<a id="evidence-records"></a>
## 7. Data, read-only investigation, and records

### 7.1 What reaches the model

Actual arguments are submitted separately from sampled context. Relevant user/developer/instruction-file material and host answers, task background, recent execution, and compaction summaries retain source categories. Assistants, tool results, skills, and pending arguments cannot independently grant authorization. Persistent tasks need no quote-registration, coverage proof, or original-file digest credential.

The reviewer may use `history_search` and `history_page` for the current session and related delegation sources. Use `nextBeforeSeq` as `beforeSeq` to continue a search; no matches and an unfinished search are different. To read part of a long event, use `eventSeq`, `offset`, and `maxChars`, then continue at `nextOffset`. Preview text can contain labels or omitted lines, so its character positions are not raw offsets. Initial material tries to retain early delegation and middle restrictions, but a newer compaction summary may displace an older one that is still useful. An empty result does not establish that no restrictions apply. Forks use host-inherited records; real forks and long tasks are not fully verified.

File investigation uses DSH’s read permissions. A path’s location inside or outside the workspace does not change those permissions. The plugin does not provide Git status inspection.

<a id="shared-drive-reads"></a>
#### Reading network shares

On Windows, find **Allow automatic approval to read network shares** in plugin settings. It is off on new installs and when upgrading from a version without it. Turn it on and save if the reviewer needs shared files and the selected model service can receive them. Shared content needed for a decision may be sent to that service. No restart is required: new requests use the saved value, and submitted requests keep their earlier value. To turn it off again, restore the default and save.

- **Off on Windows:** The reviewer skips direct share paths, mapped drives, and drives it cannot confirm are local. The same applies when it looks up project instructions. A skipped lookup does not by itself cause denial; the reviewer can still use other evidence.
- **On on Windows:** The reviewer can look up direct share paths and mapped drives that DSH can access, when needed. This build also requires permission to list parent directories, so a lookup can fail even if the file itself can be opened directly. Include a trailing separator when specifying the share root itself. The plugin does not follow local links to their targets in either setting.

The setting does not change the acting assistant’s permissions or retract material already sent. Relevant project instructions that DSH has loaded into the conversation can still be sent for review. On non-Windows platforms, the reviewer can still read mounted network directories when the setting is off. Already connected Windows mapped drives and other path cases still need verification; see [ISS-646 (Chinese)](<issues.md#share-verification>).

| Tool | Current fixed boundary |
| --- | --- |
| `read_file` | UTF-8 byte window, at most 65536 bytes per call, continued with nextOffset; binary status is explicit |
| `file_info` | Type, link status, and available host metadata; no execution |
| `list_dir` | One level, at most 200 entries in name order; continue the same directory by passing `nextOffset` as `offset` |
| `search_files` | Literal, case-insensitive by default; per call: depth 8, 500 files, 1 MiB/file, 16 MiB total, 200 hits; pass `nextAfterPath` / `nextAfterLine` as `afterPath` / `afterLine` to continue |
| `find_files` | Simple wildcard; per call: depth 16, 200 results, 20000 traversed entries; continue using the returned position |
| `process_list` | Read-only query, up to 50 processes per call. It first returns status such as name and start time, without reading startup arguments by default. For relevant startup arguments, it checks the host’s registered task terminal. On Windows, one system query requests the start time and startup arguments together. Arguments are not used for review if the time does not match. The query can still request arguments from a replacement process; see ISS-626 in [current issues (Chinese)](<issues.md>). Process status remains available when ownership cannot be confirmed |
| `action_arguments` | Serialized arguments of this bound action only; at most 32768 characters per call, continued by passing `nextOffset` as `offset`; cannot read another action or session |

These limits apply to individual calls. Relative paths use the working directory of the requested operation. If that directory is unknown, the reviewer reports the missing information rather than substituting the plugin’s directory. If a lookup was truncated, failed, or was cancelled, check what was actually searched. See [current issues (Chinese)](<issues.md>) for platform and path limitations.

### 7.2 Read records correctly

Open **Review records** in the session that produced the approval. Check the final outcome before the model’s decision, its source and reason, and the model used. A model allow is not final approval. **Share reads allowed in this review** shows the setting for that request, not whether the reviewer used a network share. **Not recorded** means the record has no usable value for that setting. The investigation summary shows recorded lookups, but it may omit automatic project-instruction lookups or the reasons they were skipped.

Records show preparation, queue, model, investigation, and human wait separately. `toolMs` counts investigation inside approval, not execution of the approved tool. The page can estimate execution time by subtracting approval time from the total for the same call. It only shows that estimate if the complete approval interval falls inside the observed tool interval. Check the actual timestamps before comparing performance; live trajectory timing still needs verification. Usage is recorded when available; check the provider for cost.

- Off still retains basic approval outcomes; it does not prohibit all storage.
- Default summary retains reasons, sources, and investigation summaries, potentially including commands and private text.
- Full adds actually obtained prompt, input, returned reasoning, and raw response. Reasoning text is not complete internal thought or proof of correctness.
- Full cannot reconstruct old missing data. Reduced capture does not delete old data. New views may omit retired fields while preserving original files.
- Investigation summaries retain actual status, truncation, skipped categories, checked and unchecked ranges, and available continuation positions. No matches and unfinished search differ; neither `ok` nor an empty result proves full coverage. Missing fields are not invented for older records.

<a id="trace-redaction-limits"></a>
Audit, notices, and records process sensitive output before trimming, independently of model input. Memory, disk, and read-back paths now apply consistent processing, but real repeated reloads and late writes are not fully verified, and rules cannot recognize every secret. Restrict local access and manually inspect screenshots, summaries, logs, and backups before sharing. Deleting local records cannot retract credentials already sent to a provider.

Lists and details distinguish complete, partial, and unreadable records (`readState=complete|partial|unreadable`). A final outcome that was read is retained. A missing field after an unsuccessful read does not mean it was never recorded. Failed refreshes retain and label the previous result; a successful retry restores current information. The page distinguishes model-generation truncation from field-display clipping; clipping does not change stored text. Rows held only in memory are not saved and may disappear at shutdown or restart. Preserve the necessary information already available before troubleshooting; do not start by deleting files.

### 7.3 Data locations, retention, and recovery

Runtime data is under `$DSH_HOME/approve-for-me/` (`~/.dsh/approve-for-me/` when unset): session-models.json holds choices, reviews/ holds per-session JSONL, install-state.json holds migration and delegation-display state, and audit.log holds a private audit copy. Uninstall preserves these by default.

Session choices allow at most 200 entries. Capacity rejects new sessions rather than silently evicting existing choices. Before saving over corrupt state, the original is backed up completely to session-models-backups/ (latest three kept), then an empty table is rebuilt. Old choices need resetting. Backup failure leaves the original untouched. Backups can be sensitive and are not model input.

Read-back window, detail clipping, memory reclamation, and disk retention are separate. The default 200-row list is not a disk cap. Memory has recent-approval windows, idle-session eviction, and a resident-session limit rather than intentionally retaining every file row. Unpersisted rows still need retention, and real storage pressure and long-task usage are not fully tested. Both disk zero values disable cleanup. Back up for retention, do not share record directories between instances, and do not clear history as a normal-task workaround.

Audit also goes to host stderr, with the latest 512 lines in memory. Disk audit.log rotates at 2 MiB with two older files, at most 6 MiB total. These are not reviews/ retention limits. Audit failure or a full queue degrades logging without changing approval. A clipped log is not complete input. Disabling waits only a limited time for records and audit writes. Shutdown reports pending writes, unconfirmed investigation exits, and model streams separately. A return from shutdown does not establish that all of them have finished. Back up information that needs to be retained.

<a id="troubleshooting"></a>
## 8. Troubleshooting

| Symptom | Check and action |
| --- | --- |
| Settings, preset, or client missing | Exact host, full plugin version, enabled state; restart/refresh safely and inspect loading errors, not admission exemptions |
| Migration pending; host handles approval | Check the data-sending baseline and each incompatible legacy choice separately. If an effect is unclear, keep the older version or leave takeover off |
| Saving fails / read-only | Check local loopback access and invalid fields. Correct the retained draft and save again; for loading failures, back up and correct the configuration |
| Model unavailable or route resolution times out | Check the selection layer, catalog, credentials, and remaining time. Stop repeated requests and retain sanitized errors for the administrator |
| OpenCode Go review returns `INVALID_REQUEST` and the details identify a missing session header | Check that `dsh-opencode-go-x-session@1.2.2` is installed and enabled in the running DSH profile. This version was verified with synthetic review requests on rc.5. `INVALID_REQUEST` alone does not identify a missing header |
| Correction or revocation during review | Confirm that the original request was cancelled or rejected. Sending a message is not an emergency stop; check DSH’s final decision and the actual tool outcome. If the plugin record disagrees with DSH about cancellation, use the DSH result and actual side effects |
| Unexpected fork or delegated coverage | Check session type, the fork delegation root, actual preset, and policy. On rc.5, DSH can tell a covered agent that escalation is always rejected; the agent may stop before making a request. Check whether DSH received a request before treating it as a model denial. To disable, handle in-flight requests and use the host's plugin-disable action |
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

Restart safely and refresh. Confirm the plugin has exited, standard presets remain, and ordinary sessions work. Disabling or removing the plugin requests cancellation of in-flight reviews and closes manual waiting. It preserves runtime data by default. A card disappearing does not prove background work exited, and it cannot retract data already sent or undo an operation that took effect.

The host may save a whole preset-table snapshot in user configuration. A retained auto-approve entry after removal has no plugin review and follows the retained host configuration; custom values need not equal a standard preset. A default pointing to a deleted entry may make permission settings unreadable. Restore the backup or select an existing standard default first.

For manual cleanup, stop the host or establish that no settings writes are occurring. Locate profiles/<profile-name>/cordis.patch.yml and remove only auto-approve and its child lines under the permission row's config.presets. Preserve other presets, defaults, and unrelated rows. Load safely and check; restore backups on failure rather than deleting the whole file.

Reinstallation can read retained data, not recover records never persisted or already cleaned. To erase plugin data, stop every host using it and back it up, then delete only `$DSH_HOME/approve-for-me/`. This loses records, choices, and migration state; reinstallation may ask for migration acceptance again.

## License

See the [MIT license](<../LICENSE>), [third-party notices](<../NOTICE>), and [Apache-2.0 license](<../LICENSES/Apache-2.0.txt>).
