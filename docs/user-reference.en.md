# User reference

[中文](<user-reference.md>) · [English home](<../README.en.md>)

This reference describes `0.2.2-alpha.7+dsh.0.2.1-rc`. **This alpha is for isolated testing on Windows only. Do not use it for everyday automatic approval.** Record the full revision or archive checksum for installation, reproduction, and rollback. Before enabling the plugin, read the [usage limits](<#known-issues>) and [current issues (Chinese)](<issues.md>). See the [changelog](<../CHANGELOG.en.md>) for version changes.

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

**Check what a permission change would affect.** Permission to write a file does not authorize changing permissions on its entire directory. The [authorization check](<#permission-check>) can block the change even if the model recommends allowing it. Commands that trigger [mandatory denial](<#command-checks>) are rejected before model or human review.

The [network-share setting](<#shared-drive-reads>) controls the reviewer’s own file lookups on Windows. It does not limit DSH’s own reads or exclude material already loaded into the session. If shared project instructions must not go to the selected model, use a local workspace that does not load those instructions or a standard preset outside the plugin’s coverage.

Use synthetic data in an isolated environment that restricts file, process, and network access. Creating a new session or changing `DSH_HOME` does not change the host's read permissions. See [current issues (Chinese)](<issues.md>) for other limits and pending checks.

### New messages and cancellation

Review uses material that had entered the task context when DSH received the escalation request. Queued messages are not used for the current review. Restrictions in a later message apply to subsequent requests once DSH processes it. The reviewer can still check the current state of files and processes.

**Stop the affected task before narrowing or withdrawing permission.** Specify the affected targets, permitted actions, and number of uses. Revoking permission does not undo an action that already ran. When a request covers several targets, the notice can also name a target you never authorized instead of the one you revoked. Check pending requests, tool results, and actual permissions for each target.

**Sending a message is not an emergency stop.** To stop a pending operation, choose **Reject** on a card that still accepts answers, or cancel the original tool request through DSH and check the result. A message queued during review may be processed after the decision. By the time the assistant sees “was referred for a manual decision,” the request may already be settled. This notice reports the referral, not a need for another answer. Check the final decision and the tool result first. Even an approved tool may have failed to start. Do not approve the same operation again. Closing or refreshing the page, or disconnecting, does not cancel server-side approval. A late message cannot retract an already settled allow. Keep actions that require a human decision every time outside this plugin's coverage, using a host flow with an actual human answerer.

<a id="installation"></a>
## 1. Install, update, and confirm

### 1.1 Version and environment

| Component | Current requirement |
| --- | --- |
| Plugin | `0.2.2-alpha.7+dsh.0.2.1-rc`, runtime code `75f13fc`. If you only have a version number, check the source revision and archive checksum with the supplier first. |
| Host | Declared range: DSH `0.2.1-rc.1` through `0.2.1-rc.5`. In a Windows Web test on rc.5, upgrading from alpha.6 preserved the reviewer model and manual fallback settings. An authorized write completed automatically. When only submission was authorized, the request went to a human. Rejecting it left the file unwritten. See [current issues (Chinese)](<issues.md>) |
| Node.js | Plugin declaration: `>=20`; host dependency requirements also apply |
| Installer | pnpm; check with `corepack pnpm --version` |
| Local file investigation | Uses the host file service, not a plugin-specific Windows handle layer or `koffi` |

`+dsh.0.2.1-rc` identifies the compatibility line and does not affect SemVer precedence. The leading `0.2.2` is the plugin version, not the host version. Routine maintenance has ended for this line. Alpha.7 does not support DSH `0.2.0`, final `0.2.1`, `0.2.2`, or `0.3.0`. Do not bypass version checks.

`@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-typert-protocol`, `@deepseek-ai/dsh-llm-deepseek`, and `@deepseek-ai/dsh-launch-environment` must match the host RC and come from the same installation tree. The package also declares `@deepseek-ai/dsh-anonymous-user-id` for the same RC range and `@deepseek-ai/cordis` for `~4.0.4`. Do not install a second, mismatched set of host interfaces. Normal loading does not establish Desktop, non-Windows, or complete path-alias verification.

### 1.2 Install from GitHub

For DSH `0.2.1-rc.5` Web, follow the [installation and update instructions](<../README.en.md#install-web>). To update a third-party plugin, uninstall the old version and reinstall from one address. A commit pins the source; a branch selects its tip at installation time and does not enable automatic updates. If you still see alpha.6, check the installation source first. That version can miss dangerous scripts. For verified source or an archive, see [local installation](<#install-script-approval>).

**Restarting interrupts tasks.** Before updating, save `mode=off`, switch the default and active sessions to standard permission presets, wait for tasks to finish or stop safely, and back up configuration and needed records. Restart a service from a management terminal outside its process tree.

For the CLI, confirm the target profile (the named configuration loaded by the instance), Git, pnpm, and access to the package source. Replace `web` if using another profile. **Run only one command.**

Pin alpha.7 by full commit hash:

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#ea8f06210acdda9b34fe9bbf376eb92d1ee15025
```

Or install from the frozen alpha branch:

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha
```

Keep the installed full revision or archive checksum for reproduction and rollback.

<a id="install-script-approval"></a>
### 1.3 Source directories, local packages, and installation failures

**Already have a verified `.tgz`?** Make sure the CLI targets the isolated instance, run `dsh plugin --profile web add` followed by the full archive path (quote it if it contains spaces), then check the installation as described below. Skip cloning and repacking.

For the published source, use a separate deployment directory. Do not link an actively edited tree to an everyday instance:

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
4. Confirm ordinary sessions work first. Only in an isolated test environment, check [upgrade changes](<#migration>), the reviewer, and coverage. If you saved `mode=off`, open **Approval scope and rules**, set **Automatic approval mode** back to **Check rules and review with a model** (`mode=rules`), and save. Switching permission presets alone does not turn it back on.
5. Create a session and choose **Auto approval**. For example, ask the assistant to total some synthetic orders by region in a new file you authorize outside the workspace but within the isolated test directory. Confirm that an escalation was requested. Check the final decision, model response, tool result, and totals separately. An ordinary write inside the workspace may need no approval, and approval does not mean the action succeeded.

For loading failures, keep versions and sanitized errors and use a matching artifact, rather than bypassing admission. Retain the old package and configuration backup. Stop takeover before rolling back and check old configuration semantics; do not apply retired new-version fields blindly to the old version.

<a id="migration"></a>
## 2. Upgrade from the old approval core

This version changes how review material is sent and how some legacy usage limits apply. The following old mechanisms no longer participate: review-data redaction and withholding, raw-text send confirmations, the cross-turn authorization switch, sensitive-name blacklists and extra-directory grants, tool-round limits and uniform per-tool deadlines, cumulative cooldown, and layered capture/scan/backfill/model-byte denial budgets. Old fields are used for migration detection only. Settings no longer show their controls, and the plugin does not rewrite user configuration. Applying a complete host configuration can retain those fields, but only effective fields are validated and used. A successful save does not restore a retired mechanism.

Model and session choices, explicit temperatures, languages, notices, manual approval, concurrency, and applicable record settings should remain in effect. This candidate reads legacy `{model: "provider/model", max}` rows by separating the provider and the full model ID. It preserves `max`, including `0`, without rewriting the file just because it was read. An ongoing authorization does not expire just because the turn changes or the session is compacted. Each action is reviewed separately. “This operation only” and “this turn only” do not grant ongoing permission. Before narrowing an existing authorization, [stop the affected task and check the outcome](<#new-messages-and-cancellation>).

### Handle upgrade changes that affect use

Until the required decisions are accepted, DSH handles approvals. The plugin neither sends review material nor changes the approval policy of newly delegated agents. DSH does not apply the plugin’s old text denial rules. In a session that would otherwise use automatic approval, choose **Open plugin settings** to review the changes.

- **Data sending.** Older versions could mask action arguments, session text, or local file contents before review, or ask first if masking failed. This version sends the original text needed by the selected reviewer without those custom masking rules or a per-request prompt. The page may show an old setting without explaining this change. A missing explanation does not mean the old protection remains. If the material must not be sent, choose **Decide later** and leave automatic approval off.
- **Individual legacy choices.** If the old `tools` list is nonempty, accept that it no longer limits which tools are reviewed. If the old `denyPatterns` list is nonempty, accept that actions it blocked may now be allowed by the model. The page shows the number of entries, not the old names or rule text. Review each applicable item separately. An empty or unset list does not add a decision. Other retired limits or data choices may also require confirmation.

In settings, review the effects, check the changes you agree to, and choose **Accept the changes above**. To keep working with DSH approvals, choose **Decide later** and return to the session. Acceptance removes the list and saves your decision in plugin state without rewriting your old YAML settings. **Accepting does not enable automatic approval for every session.** Check the session’s permission preset, automatic approval mode, and selected model. The request-time cutoff and the narrower process-argument reading rules do not require extra confirmation.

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

**Auto approval and Auto review are different permission presets.** In DSH `0.2.1-rc.5`, the experimental **Auto review** preset (`auto`) reviews tools before execution and runs approved calls with full access. This plugin’s **Auto approval** preset (`auto-approve`) keeps the workspace sandbox by default and reviews escalation requests only. Adding `auto` to the plugin’s preset list does not add a second confirmation to each host review. It may change the approval policy of delegated agents. Keep the presets separate. If you added `auto`, remove it from the plugin’s list, save, and check existing delegated tasks before starting a new session.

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

Open **Plugins** → **Installed** → this package’s details. The data-use notice, default review model, reasoning effort, network-share setting, review time limit, and what happens when review does not approve are visible without expanding a group. Other settings are grouped. **Save** is outside the groups. Open **Help** next to a field with the mouse or keyboard without changing your draft.

**Red text at the top does not always indicate an error.** When a group is collapsed, alpha.7 shows approval status, full-text recording warnings, and input errors in the same red text. Select **Automatic approval mode** or **Record contents** to open the group and locate the setting without changing it. Full-text records may contain private information. Saving **Summary only** affects future records and does not remove old files.

Saving requires host-local loopback access (`127.0.0.1` or `localhost`). Use local management or administrator configuration if a remote page is read-only. Check for field errors and verify the time limits in seconds before choosing **Save**. You cannot submit an unchanged or invalid draft, or save again while a save is in progress.

- When you see **Settings saved.**, the plugin has read back and confirmed the changes. Edits made during confirmation are still a draft.
- If a change is unconfirmed or has been written but is not yet in effect, choose **Reload** before trying to save again. If the returned values differ, check the fields named in the message.
- A failed save keeps your draft for correction and retry. Leaving the page discards unsaved edits.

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

**Check how well the model understands the scope of permission before comparing speed and cost.** Even with the full instructions, a model can miss a restriction, approve an unauthorized action, or block a valid one. For long sessions, nested delegations, and complex scripts, choose a model that follows instructions, finds earlier decisions, uses investigation tools, and reasons about the actual consequences. Try the same write twice with synthetic data in an isolated environment: first authorize the write, then in a separate test authorize only submitting the request. Check the model’s rationale, the final decision, and whether the file was actually written.

If even one mistaken approval could cause unacceptable harm, choose a permission preset outside the plugin’s coverage that actually requires a human decision before starting the operation. Neither a visible approval card nor a manual fallback after denial guarantees a chance to confirm an automatic approval.

Open the reviewer control next to the permission menu below the message box. It may say **Not specified**. With a covered preset, you can select a reviewer before sending the first message. The choice is saved for this session automatically. **Not specified does not mean no data will be sent.** A new session can indicate that it follows the acting model while the actual reviewer is still unknown. If you restrict who can receive data, check the session choice, mappings, and global default before sending the task.

Selection follows **session choice → acting-model mapping → global default**. **Follow global (clear this session)** removes the session choice but still checks mappings first. An unavailable selection goes directly to the global default, not another mapping. Save the global default in settings. Leaving it empty makes an independent call to the acting assistant’s model. A configured but unavailable global default causes a failure.

In narrow windows, the reviewer control can cover part of the permission menu. Widen the window if necessary to verify the preset. If an upgrade decision is pending, use the notice to open settings. A catalog entry does not prove availability.

**Requested model** is the initial selection, not proof of a transfer or charge. Expand the request in **Review records** and check **Model actually used** and the number of attempts. A request can time out in the queue before the model receives it. Conversely, if a person answers early, the record can omit a call that already started. Check the provider’s call and usage records to confirm where data went or what was billed.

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

Before every call, the plugin estimates the input and trims older investigation results first if needed. A long action preview or accumulated evidence can still exceed the window. When assembly fails, check what was omitted instead of repeatedly resubmitting. A small output cap can also be spent on reasoning before the model reaches a conclusion. Check time, estimated bytes, tokens, and cost separately. Model catalog lookup observes cancellation and deadlines. No new file lookup starts after the deadline, but a directory read already in progress can delay the timeout result. Settlement does not prove background work has exited.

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
| `ui.injectMaxBytes` | integer | `2048` | Maximum UTF-8 bytes per notice. `0` removes the overall limit but cannot restore omitted or individually shortened details | Save |
| `ui.trace.ownView` | boolean | `true` | Controls the view, not capture. The tab may remain and opening it may still load the list | Save and reopen to check |
| `ui.trace.turnSummary` | boolean | `true` | Timing comparison; the requested tool’s duration may be unavailable | You can save the change, but timings may still appear when off |
| `ui.trace.legacyRow` | boolean | `false` | Optional approximate trajectory row, not a native host event | Save and refresh the page to check |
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

Both disk limits default to zero: **records are not automatically deleted and disk usage grows**. Cleanup is not a substitute for backups. Reducing capture, hiding the view, or shortening the list does not delete old files.

### 5.5 Language and migration

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `language.ui` | string | `"auto"` | Auto follows host, or zh/en; custom names are preserved | Save |
| `language.agent` | string | `"en"` | zh/en for prompts, policies, tool descriptions, and notices | Save; later reviews |
| `migration.dataSendingAccepted` | string | `""` | At most 128 characters; only exact `c71519d:data-sending-v1` accepts the deployment change | Reload; no page control |

`migration.acceptedChoices` is a deployment setting, not an ordinary settings control. It takes an array of strings and defaults to `[]`, meaning no individual legacy changes are accepted by deployment. It matches only detected incompatible fields not covered by the data-sending baseline. Apply or reload host configuration for it to take effect. See [migration](<#migration>).

**Why are notices and rule explanations in a different language from the interface?** The interface follows DSH by default, but reviews and notices default to English. In plugin settings, change **Review and notification language** and save. This changes review prompts and notices for subsequent requests. Changing the interface language updates record labels without translating saved reasons, model responses, or tool results. The host preset menu may still show a Chinese name.

<a id="results"></a>
## 6. Cards, outcomes, and new requests

The card appears above the composer with the request reason, stage, countdown, and **Reject** / **Allow once**. Check the tool, target, and action before deciding. For a long command, choose **Expand** and scroll inside the card to check the last lines, review rationale, and remaining time before answering. For actions such as writing a file, start with **Action arguments**. The file body is not expanded by default. Choose **Expand** to check the contents. A very long target path, a path identical to the request reason, or a patch with no other arguments can leave the summary empty. If you cannot verify the full text, do not approve based only on the request reason. Temporarily unavailable text does not mean approval has ended. Stopping instructions are under **Help**.

The command text does not include a working directory supplied separately to the tool. Two identical cards can refer to different files if a relative path is used in different directories. If you cannot distinguish them, do not guess. Reject or cancel the request and check the full tool call and working directory in the session.

**Seeing a card does not mean the action will wait for you.** In main and forked sessions, you can answer during automatic review by default. If your valid answer arrives first, it determines the outcome. If the plugin approves first, DSH can run the action immediately. **Ask for a manual decision** (`fallback=ask`) sends eligible requests to a human only when automatic review does not approve them. The default is to reject them. Delegated agents have no manual fallback. A person cannot override an H1–H3 denial.

“Only submit a request; wait for my approval before acting” limits what you authorize but does not change the approval mode. The review model should decline to approve the action automatically, but it can misunderstand. If you must decide in person, choose a preset outside the plugin’s coverage that accepts human answers before starting the task. If the assistant reports that automatic approval was withheld, check the request, rationale, and final decision in **Review records**. A high authorization rating on the card does not mean you have consented to execution. Do not relax safeguards or approve an action based on that rating or the assistant’s suggestion alone.

Enter activates a focused button; elsewhere on the card outside inputs/buttons it means Allow once, and Esc means Reject. Enter in the composer still follows host sending behavior. The message queue differs from the review-request queue. The plugin does not change queue/steer preference. Cards should preserve drafts and focus; full H7 interaction remains incompletely verified.

Closing, refreshing, or disconnecting does not cancel approval or reset the timer. A first-read failure shows an error. When a refresh reports a failure, the old card is marked stale, its countdown is hidden, and it stops accepting answers. That does not mean the server settled the approval. Check the actual status and outcome after reconnecting. If the card still does not accept answers, do not assume your answer was recorded. To stop the action, cancel the original request in DSH and check the outcome.

`human.timeoutMs` affects both early answers during review and later manual fallback. With `timeoutFrom=request`, time counts from request entry and the early-answer window can expire; that disables the human card without ending model review early. Actual manual handoff uses only the remainder and rejects if it is already exhausted. With `timeoutFrom=handoff`, manual fallback timing does not start during review; it starts at actual handoff. A zero human timeout hides the card during review and immediately rejects manual handoff, while automatic review continues under its own deadline.

| Outcome / cause | Meaning and next action |
| --- | --- |
| `allowed-once` | One operation only; inspect its actual tool result for execution success |
| Direct denial under H1–H3 | No model call; neither model nor human can override. Remove incidental text or choose a materially safer action before requesting again |
| Model recommended allowing a permission change, but it was not automatically approved | Check the final outcome, target, and scope. The request may exceed your authorization, or the [permission check](<#permission-check>) may have misunderstood it |
| Above ceiling / unknown action | Missing tool arguments can be misreported as exceeding the permission limit or hitting a deletion rule. Check the record’s reason, the actual arguments, and the working directory instead of granting broader access |
| Model did not approve | Check why. The notice can omit the reviewer’s reason. Do not expand permission just because it says the action is outside the authorized scope. Use a materially safer approach, or consider new effects only after understanding the risks and only where policy permits. H1–H3 and critical-risk prohibitions still apply |
| Timeout / failure / invalid conclusion | Review did not finish, not a danger verdict. Check the actual stage, model, and configuration; a new request can follow recovery. Stop repeated requests for persistent failures |
| Relevant source unavailable | Check the record for missing material and unread ranges. Later messages do not trigger another review. To stop this request, reject on a card that still accepts answers or cancel through DSH, then confirm the outcome |
| Waiting for a human | Not a final denial; decide on a still-answerable card before expiry |
| `cancelled` | Original request cancelled, without a danger verdict; late results cannot reverse it |
| Plugin stopped | In-flight work ends for that reason, not as a user denial. Handle tasks safely before disabling |

An approval settles once. Settings changes, stale clicks, and late model results cannot change it. For mandatory human review, stop takeover and confirm the chosen host preset actually supplies a human response channel.

<a id="permission-check"></a>
### Why wasn’t the action approved when the model said yes?

Retrying a failed edit with another tool to write the same content to the same file is different from relaxing permissions on a whole directory. The latter can change who may read or write those files in the future. Neither a previous automatic approval nor the assistant’s justification authorizes that change.

For recognized permission changes, the plugin also checks the target, permissions, and scope. A failed check causes denial by default. Main and forked sessions with `fallback=ask` can refer the request to a human. **A lack of automatic approval does not necessarily mean you failed to authorize the change.**

Open **Review records** in the requesting session. Find the request by tool and time, then expand it:

1. Start with **Final approval outcome**. If it says **Rejected**, the action was not approved even if **Model review result** says **Allow**.
2. Check **Decision made by**. For a **Rule check**, read **Reason for the rule decision**. The model can also recommend denial while the plugin separately identifies a revocation. If a person answered, their decision takes precedence.
3. **Rationale source** refers to the text below it, not the rule explanation above. After a denial goes to a human, any rationale from the model still describes the model’s view. If a person answers first, the model may not have reached a conclusion. Older records may omit a rationale or describe manual approval as model approval. Check **Decision made by**, the actual response, and the tool result.

**Check the new target when switching directories.** Permission to change `proj-old` does not apply to `proj`. Saying “do the same for the other directory” may leave the plugin unable to identify the permissions. If you intend to authorize the change, specify the new directory, affected user or group, permissions, and scope. You do not need to copy the command. Do not broaden access just to dismiss the warning.

An “Allow once” answer to a question applies only to the operation you agreed to. Asking what happened is not a new grant. In long tasks, the plugin may fail to link an answer to its question if it can only retrieve the answer through a history lookup. Check the original question, the answer, and the execution record first.

**Check the actual result before retrying.** A tool error does not mean permissions stayed unchanged. If you have confirmed that the original command did not run and still needs elevated access, you can explicitly authorize one retry of that command. The plugin reviews the new request separately. You cannot reuse the previous approval card. If the command or its effects are unclear, stop the affected operation first.

<a id="denial-help"></a>
### When the assistant asks for permission after a denial

**Find out what would change. You don’t need to judge whether a script is safe.** Denial notices usually include the model’s reason. If the plugin also detects a revocation, the assistant may see only the revocation and command, without a read-only check the model suggested. A prompt to ask the user does not mean a prohibition can be overridden. On DSH `0.2.1-rc.5`, a tool error can also attribute an automatic denial to you. Both messages may refer to one request.

1. Open **Review records** in the session that made the request. Use the tool name and time to find the operation. Expand it and compare the request reason, who made the decision, and the rationale. The request reason is the assistant’s account, not necessarily the reviewer’s assessment. Records can be incomplete. A missing reason is not evidence of safety.
2. If the effects are unclear, ask the assistant to investigate within its existing permissions first. For example, permission to enter an isolated test instance does not imply a need to sign in to an external account. Ask the assistant to identify the prompt and check whether testing can continue with it dismissed.
3. If the task really needs additional access or has new consequences, consider the alternatives, risks, and what would remain undone without approval. If unsure, keep the existing restrictions and pause that operation. Other authorized work can continue. Repeating an authorization does not fix a script or restart a denied request.

<a id="command-checks"></a>
### H1–H3 mandatory checks

H1–H3 inspect command text in covered escalation requests and cannot be separately disabled. The cases below should be denied outright. **Approval does not establish that a deletion target is safe.** This build fixes missed trailing switches when a parenthesized PowerShell pipeline or conditional computes the target. If the target is unclear, reject or cancel any pending request. Verify the actual path and the tool result before deciding how to proceed.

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

- **When disabled on Windows:** File and project-instruction lookups skip direct share paths, mapped drives, and drives that cannot be confirmed as local. At the start of review, the plugin uses the working directory already recorded by DSH without asking DSH to access it for verification. If drive checks keep failing, even local files can be unavailable to the reviewer. Review can continue if other evidence is sufficient. Ask an administrator to check the drive lookup instead of enabling network shares just to read local files.
- **When enabled on Windows:** The reviewer can look up direct share paths and mapped drives that DSH can access when needed. A share root can be written with or without a trailing separator. If a parent directory cannot be listed, the plugin tries to verify the known path one segment at a time. If it still cannot verify the path, provide a path that can be checked directly or supply the information needed for the decision.

In either setting, Windows file investigation skips links it recognizes. Some special paths still need verification; see [ISS-646 (Chinese)](<issues.md#share-verification>). The setting does not change the acting assistant’s permissions or retract material already sent. Relevant project instructions that DSH loaded into the conversation can still be sent for review. On non-Windows platforms, the reviewer may read mounted network directories even when the setting is off. Earlier builds were tested with direct share paths and mapped drives under both settings on Windows; see [ISS-646 (Chinese)](<issues.md#share-verification>) for remaining link, permission, and in-flight cases.

| Tool | Current fixed boundary |
| --- | --- |
| `read_file` | UTF-8 byte window, at most 65536 bytes per call, continued with nextOffset; binary status is explicit |
| `file_info` | Type, link status, and available host metadata; no execution |
| `list_dir` | One level, at most 200 entries in name order; continue the same directory by passing `nextOffset` as `offset` |
| `search_files` | Literal, case-insensitive by default; per call: depth 8, 500 files, 1 MiB/file, 16 MiB total, 200 hits; pass `nextAfterPath` / `nextAfterLine` as `afterPath` / `afterLine` to continue |
| `find_files` | Simple wildcard; per call: depth 16, 200 results, 20000 traversed entries; continue using the returned position |
| `process_list` | Read-only query, up to 50 processes per call. It first returns status such as name and start time, without reading startup arguments by default. For relevant startup arguments, it checks the host’s registered task terminal. On Windows, the second stage verifies the start time through a process handle and reads arguments only for the attributed process ID; arguments are not used for review if the time does not match. On other platforms, the plugin first checks the start time and process name, then reads the arguments and checks the start time again. The process can still change between queries, so another process’s arguments could be read. PID reuse, insufficient permissions, and exit timing in real processes still need verification; see ISS-626 in [current issues (Chinese)](<issues.md>). Process status remains available when ownership cannot be confirmed |
| `action_arguments` | Serialized arguments of this bound action only; at most 32768 characters per call, continued by passing `nextOffset` as `offset`; cannot read another action or session |

These limits apply to individual calls. When `pwsh` specifies a `workdir`, the reviewer uses it for relative lookups. A relative `workdir` starts from the session directory. Without `workdir`, the session directory applies. The plugin does not substitute its own directory when the location is unknown. If the directory moved or disappeared, DSH may restore a different directory at execution time. Check absolute paths and the tool result when files share a name. Each search page covers only what was examined. An empty page is not conclusive if the directory changed or the search was interrupted or clipped. See [current issues (Chinese)](<issues.md>).

### 7.2 Read records correctly

Open **Review records** in the requesting session and select the relevant entry. Check **Final approval outcome** first, then who decided, the model’s recommendation, and the rationale. If the outcome is **Allowed once**, check the tool result in the conversation to see whether the action succeeded. Missing usage after a timeout or early human answer does not mean there was no charge. Use the tool, outcome, and time to find the entry. Expand it to check [whether the model was actually called](<#models>) or [why its recommendation was not followed](<#permission-check>).

**Share reads allowed in this review** shows the setting for that request, not whether a share was read. **Not recorded** means the record has no saved value for that setting. **Investigation summary** shows recorded lookup statuses and ranges, not a complete access log. Check **Material gaps** to see why project instructions or other material were unavailable. The default summary distinguishes a missing file, an empty file, a skipped lookup, and a failed read; you do not need to turn on full capture. A missing project-instructions file does not by itself mean the review failed.

**Why does a rejected request show “Tool execution (estimated)”?** The page subtracts approval time from total tool time. The difference may just be time the host spent handling the denial and returning an error. It does not show that a command ran. Check the tool result in the conversation and inspect the actual target, such as the file in question. **Stage** on a completed record is the last recorded stage. `toolMs` counts investigation during approval. Usage is recorded when available; check the provider for cost.

- `off` retains basic outcomes and the working directory. This version can also store target paths for permission changes.
- Default summary retains reasons, sources, and investigation summaries, potentially including commands and private text.
- Full adds actually obtained prompt, input, returned reasoning, and raw response. Reasoning text is not complete internal thought or proof of correctness.
- Full cannot reconstruct old missing data. Reduced capture does not delete old data. New views may omit retired fields while preserving original files.
- The summary can show truncation, skipped items, and saved counts, but it may not include where to resume or which directories were unread. An empty result means there were no matches in the part searched.

<a id="trace-redaction-limits"></a>
Audit, notices, and records have their own masking rules, separate from model input. Record masking now covers errors under **Material gaps**. **Masking is not complete:** a long model rationale or error can be shortened before masking, leaving sensitive fragments on disk even if the page does not show them. Inspect the file you intend to share, especially paths, commands, errors, and reasons. Turning off detail capture (`ui.trace.capture=off`) still retains basic outcomes. A permission check’s reason may also include the target path. Changing settings does not rewrite old files. Deleting local records cannot retract material already sent to a provider.

Lists and details distinguish complete, partial, and unreadable records (`readState=complete|partial|unreadable`). A final outcome that was read is retained. A missing field after an unsuccessful read does not mean it was never recorded. Failed refreshes retain and label the previous result; a successful retry restores current information. A generation-limit warning can also mean that a long rationale was shortened, even when the model returned a valid decision. Check the final outcome and finish reason before retrying or raising the limit. A shorter display limit does not change the stored text. Rows held only in memory are not saved and may disappear at shutdown or restart. Preserve the necessary information already available before troubleshooting; do not start by deleting files.

### 7.3 Data locations, retention, and recovery

Runtime data is under `$DSH_HOME/approve-for-me/` (`~/.dsh/approve-for-me/` when unset): session-models.json holds choices, reviews/ holds per-session JSONL, install-state.json holds migration and delegation-display state, and audit.log holds a private audit copy. Uninstall preserves these by default.

At most 200 session choices can be stored. At capacity, new session choices cannot be saved. **If a session switches to an unexpected model, stop automatic approval and back up the original file before saving any session.** If the whole file cannot be parsed, the next save backs it up to `session-models-backups/` (latest three kept) and rebuilds an empty table. Backup failure leaves the original untouched. Individual invalid entries may instead be skipped, leaving sessions to inherit settings, and the next save may not create a backup. Check the recipient after read failures as well. Protect backups and confirm the reviewer before reenabling automatic approval.

The list shows the latest 200 entries by default. This is not a disk limit. Setting **Records shown at a time** to `0` hides the history list. It does not turn off recording or guarantee that files will not be read. Initial reads and older detail lookups can load the entire session file. Both disk retention limits at `0` disable automatic cleanup. Back up records you need before enabling cleanup. Older records may be lost if a session resumes during cleanup. Do not share a record directory between instances.

Audit also goes to host stderr, with the latest 512 lines in memory. Disk audit.log rotates at 2 MiB with two older files, at most 6 MiB total. These are not reviews/ retention limits. Audit failure or a full queue degrades logging without changing approval. A clipped log is not complete input. Disabling waits only a limited time for records and audit writes. Shutdown reports pending writes, unconfirmed investigation exits, and model streams separately. An omitted process is not proof that it exited; see ISS-644 and ISS-629 in [current issues (Chinese)](<issues.md>). Back up information that needs to be retained.

<a id="troubleshooting"></a>
## 8. Troubleshooting

| Symptom | Check and action |
| --- | --- |
| Settings, preset, or client missing | Exact host, full plugin version, enabled state; restart/refresh safely and inspect loading errors, not admission exemptions |
| Migration pending; host handles approval | Check the data-sending baseline and each incompatible legacy choice separately. If an effect is unclear, keep the older version or leave takeover off |
| Saving fails / read-only | Check local loopback access and invalid fields. Correct the retained draft and save again; for loading failures, back up and correct the configuration |
| Model unavailable or route resolution times out | Check the selection layer, catalog, credentials, and remaining time. Stop repeated requests and retain sanitized errors for the administrator |
| OpenCode Go review returns `INVALID_REQUEST` and the details identify a missing session header | Check that `dsh-opencode-go-x-session@1.2.2` is installed and enabled in the running DSH profile. With an earlier automatic approval build on rc.5, synthetic review requests received model responses after this header plugin was enabled. `INVALID_REQUEST` alone does not identify a missing header |
| Correction or revocation during review | Confirm that the original request was cancelled or rejected. Sending a message is not an emergency stop; check DSH’s final decision and the actual tool outcome. If the plugin record disagrees with DSH about cancellation, use the DSH result and actual side effects |
| Unexpected fork or delegated coverage | Check session type, the fork delegation root, actual preset, and policy. On rc.5, DSH can tell a covered agent that escalation is always rejected; the agent may stop before making a request. Check whether DSH received a request before treating it as a model denial. To disable, handle in-flight requests and use the host's plugin-disable action |
| No local evidence | FS_*/CWD_UNKNOWN/timeout/cancellation and host permissions; do not reinstall the old reader or broaden permissions to bypass a failure |
| Empty, failed, or missing records | Check whether the request occurred, fell outside the list, failed to read or write, or was cleaned up. An incomplete last line after an interruption may make the next record unreadable too. Preserve the file and check the actual tool result in the session |
| Only base risk grading is in use | The bundled policy could not be loaded. Pause automatic approval and ask an administrator to check the installation. Restart safely after repair and verify the result rather than just changing languages |
| Provider rate limit | Check whether the provider specified a wait time. This candidate may report an unspecified delay as longer than the remaining time. Do not keep retrying or raise the time limit on that basis alone |
| Missing permission row / unknown preset | Restore a valid standard default or configuration backup, then handle only plugin entries below |

Report through [project issues](<https://github.com/MC5Spear/dsh-approve-for-me/issues>) with full version, source revision or archive checksum, host/Node/platform, reproduction steps, sanitized configuration, and related audit lines or screenshots. Remove keys, private paths, conversation text, and token-bearing URLs. Do not reproduce with real secrets or destructive actions.

<a id="uninstall"></a>
## 9. Disable, uninstall, and recover

1. In plugin settings, open **Approval scope and rules**, set **Automatic approval mode** to **Leave approvals to DSH** (`mode=off`), and save. Handle any in-flight requests separately. This does not cancel an existing review.
2. Back up profile user configuration and required plugin data.
3. Switch the default and active sessions to a standard preset such as workspace-write. Handle default references before deleting plugin presets.
4. Disable the plugin in the host’s plugin manager, or remove it from the target profile (`web` in this example):

```powershell
dsh plugin --profile web remove dsh-approve-for-me
```

Restart safely and refresh. Confirm the plugin has exited, standard presets remain, and ordinary sessions work. Disabling or removing the plugin requests cancellation of in-flight reviews and closes manual waiting. It preserves runtime data by default. A card disappearing does not prove background work exited, and it cannot retract data already sent or undo an operation that took effect.

After removal, `entry "approve-for-me" not found` may mean the profile still contains settings for a plugin that is no longer installed. Check the installed plugins for the target profile. The host can also retain the entire permission preset table in user configuration. A leftover `auto-approve` entry provides no plugin review and follows the retained host configuration; custom values need not equal a standard preset. A default pointing to a deleted entry may make permission settings unreadable. Restore the backup or select an existing standard default first.

For manual cleanup, stop the host or establish that no settings writes are occurring. Locate `profiles/<profile-name>/cordis.patch.yml` and remove only `auto-approve:` and its child lines under `config.presets` in the `- id: permission` entry. Preserve other presets, defaults, and unrelated rows. Load safely and check; restore backups on failure rather than deleting the whole file.

Reinstallation can read retained data, not recover records never persisted or already cleaned. To erase plugin data, stop every host using it and back it up, then delete only `$DSH_HOME/approve-for-me/`. This loses records, choices, and migration state; reinstallation may ask for migration acceptance again.

## License

See the [MIT license](<../LICENSE>), [third-party notices](<../NOTICE>), and [Apache-2.0 license](<../LICENSES/Apache-2.0.txt>).
