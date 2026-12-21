# User reference

[中文](<user-reference.md>) · [English home](<../README.en.md>)

This reference covers `0.3.0-alpha.21+dsh.0.3.0-rc`. **This candidate is unpublished. Use synthetic data in an isolated test environment only.** Record the full revision or archive checksum for installation, reproduction, and rollback. Before enabling the plugin, read the [usage limits](<#known-issues>) and [current issues (Chinese)](<issues.md>). See the [changelog](<../CHANGELOG.en.md>) for version changes.

| Task | Entry |
| --- | --- |
| Install, update, and check the source | [Installation](<#installation>) |
| Update and identify obsolete settings | [Upgrade changes](<#migration>) |
| Choose coverage | [Coverage](<#coverage>) |
| Save settings and choose models | [Settings](<#settings>) · [Models](<#models>) |
| Find defaults, ranges, and zero values | [All configuration](<#configuration>) |
| Human decisions, cancellation, denial, and failure | [Results](<#results>) |
| Data transfer, investigation, and retention | [Evidence and records](<#evidence-records>) |
| Diagnose, disable, and recover | [Troubleshooting](<#troubleshooting>) · [Removal](<#uninstall>) |

<a id="known-issues"></a>
## Before use

The plugin is intended only for covered local sandbox escalations dispatched by DSH. It does not protect actions that run with full access without an approval request. Requests that cannot be confirmed as local should be left to DSH. Remote approval is not supported. **Before using remote execution, turn off plugin coverage, verify that the change took effect, and use host approval.** Opening DSH from a remote browser does not make the tool run remotely.

**What information is used for review?** Commands, relevant conversations, and file contents needed for the decision are sent to the actual selected review model service. The plugin no longer redacts this material before sending it or asks for per-request permission to send raw text. It may include private information, passwords, or keys. Related paths outside the workspace may be read when the host permits it. Choose a provider suitable for that data and control host read permissions before enabling review. `fallback=ask` follows automatic review and cannot prevent a transfer that has already happened.

**Approval can lead to immediate execution.** Models can misjudge or follow untrusted instructions. The plugin no longer runs a separate wording-based [permission check](<#permission-check>) after model approval. A [mandatory denial](<#command-checks>) goes to neither the model nor a person. If a mistake would be unacceptable, first select a standard preset outside plugin coverage with an actual human answerer.

The [network-share setting](<#shared-drive-reads>) controls the reviewer’s own file lookups. It does not limit DSH itself or exclude material already loaded into the session. If shared project instructions must not go to the selected model, use a local workspace that does not load them or a standard preset outside plugin coverage.

Use synthetic data in an isolated environment that restricts file, process and network access. If the model searches session state saved by DSH and the host allows access, it may find replies belonging to another task. In an offline check the file tool could read a synthetic session cache. The check did not use private data or send that cache to a model. Creating a new session or changing `DSH_HOME` does not change the host’s read permissions. See [current issues (Chinese)](<issues.md>) for other limits and pending checks.

### New messages and cancellation

Review uses material that had entered the task context when DSH received the escalation request. Queued messages are not used for the current review. Restrictions in a later message apply to subsequent requests once DSH processes it. The reviewer can still check the current state of files and processes.

**Stop the affected task before narrowing or withdrawing permission.** Specify the affected targets, permitted actions, and number of uses. Revoking permission does not undo an action that already ran. Check pending requests, tool results, and actual permissions for each target.

**Sending a message is not an emergency stop.** To stop a pending operation, choose **Reject** on a card that still accepts answers, or cancel the original tool request through DSH and check the result. A message queued during review may be processed after the decision. By the time the assistant sees “was referred for a manual decision,” the request may already be settled. This notice reports the referral, not a need for another answer. Check the final decision and the tool result first. Even an approved tool may have failed to start. Do not approve the same operation again. Closing or refreshing the page, or disconnecting, does not cancel server-side approval. A late message cannot retract an already settled allow. Keep actions that require a human decision every time outside this plugin's coverage, using a host flow with an actual human answerer.

<a id="installation"></a>
## 1. Install, update, and confirm

### 1.1 Version and environment

| Component | Current requirement |
| --- | --- |
| Plugin | `0.3.0-alpha.21+dsh.0.3.0-rc`. Builds can share a version number. Verify the commit and archive checksum as well. |
| Host | DSH `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3` or `0.3.0-rc.4` only |
| Node.js | `^24.22.3 || >=26.13.1`; check with `node --version` |
| Installer | A working pnpm for the target DSH; npm for packaging from source |

`+dsh.0.3.0-rc` identifies the compatibility line and does not affect SemVer precedence. File investigation uses the host’s file service. The `@deepseek-ai` packages `dsh-app-boot`, `dsh-official-bundles`, `dsh-llm`, `dsh-typert-protocol`, `dsh-user-approval`, `dsh-sandbox-policy`, and `dsh-permission-presets` must match the target DSH version and come from its installation tree. Cordis must satisfy `~4.2.0`. Do not bypass version checks or install another set of host interfaces.

### 1.2 Prepare for installation or update

This candidate is not published on the old GitHub branch. Use a verified local archive or this candidate’s source. Choose Web or the CLI, not both. Check the target instance, data directory, profile, and package sources first. The examples use `web`. The host installer can contact package registries, write caches, and modify profile dependencies. Local loading does not establish that Desktop or all installation paths work.

**Restarting interrupts tasks.** Before updating, turn off approval in the installed version (`mode=off` where available), switch the default and active sessions to standard presets, and finish or safely stop tasks. Back up the target profile, old package, and [plugin data](<#uninstall>). Review [upgrade changes](<#migration>). Restart a service from outside its process tree.

Follow the [installation steps](<../README.en.md#install-web>) to verify the new package. If DSH cannot replace the existing installation, do not load two versions together. Confirm the backup, [remove the old package](<#uninstall>) from the target profile without deleting settings or records, and install the new one. If loading fails, keep a standard preset selected and restore the previous package and corresponding settings.

<a id="install-script-approval"></a>
### 1.3 Source directories, local packages, and installation failures

**Already have a verified `.tgz`?** Make sure the CLI targets the isolated instance, run `dsh plugin --profile web add --ignore-scripts --save-exact` followed by the full archive path (quote it if it contains spaces), then check the installation as described below. Skip cloning and repacking.

For a clean copy of the candidate’s source, check `git rev-parse HEAD` and `git status --short` in a dedicated deployment directory. Stop if there are unexplained changes. Do not link an actively edited tree to an everyday instance. To install from a directory, install direct dependencies at its root, then give the directory to DSH:

```powershell
npm ci --omit=dev --legacy-peer-deps --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
dsh plugin --profile web add $PWD.Path
```

`--legacy-peer-deps` prevents npm from installing separate host interfaces. The host must still supply matching versions. `npm ci` rebuilds the directory’s dependency tree. Run it only in a dedicated copy.

Alternatively, create a local package from the source root. There is no product build step:

```powershell
$package = (npm pack --ignore-scripts --json | ConvertFrom-Json)[0]
if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
dsh plugin --profile web add --ignore-scripts --save-exact (Join-Path $PWD.Path $package.filename)
```

The first command creates a local archive. The last changes the target `web` profile’s installed packages. Neither publishes to a registry. Keep the archive at its original path; the profile may refer to it directly. Record the commit and SHA-256 for rollback.

If the package manager cannot write its configuration or cache, check the DSH account and target directory permissions first. Copying files by hand does not verify the installer. The plugin does not require an extra `koffi` installation or build-script approval. Check any dependency requesting a script by name, version, source, and purpose before deciding through the host installer. Scripts run with the host account’s permissions.

### 1.4 Restart and first checks

1. Restart the host safely and reload the page.
2. Open Plugins → Installed → this package; check the full version and settings form.
3. Find `auto-approve`, but keep a standard preset initially. The host menu may display only “自动审批”; plugin settings support both languages. This is not the host's experimental Auto review (`auto`).
4. Confirm ordinary sessions work first. Only in an isolated test environment, check [upgrade changes](<#migration>), the reviewer, and coverage. If DSH started with the plugin disabled and you then enabled it in the manager, you may need to save work, restart DSH and refresh before plugin services are available. If you saved `mode=off`, open **Approval scope and rules**, set **Automatic approval mode** back to **Check rules and review with a model** (`mode=rules`), and save. Switching permission presets alone does not turn it back on.
5. Create a session and choose **Auto approval**. For example, ask the assistant to total some synthetic orders by region in a new file you authorize outside the workspace but within the isolated test directory. Confirm that an escalation was requested. Check the final decision, model response, tool result, and totals separately. An ordinary write inside the workspace may need no approval, and approval does not mean the action succeeded.

For loading failures, keep versions and sanitized errors and use a matching artifact, rather than bypassing admission. Retain the old package and configuration backup. Stop takeover before rolling back and check old configuration semantics; do not apply retired new-version fields blindly to the old version.

<a id="restore-preset"></a>
### 1.5 What if Auto approval is missing from the permissions menu?

**Check the session’s permissions menu first.** Even after a fresh installation, plugin details can say “Could not verify that only this profile would change. The preset was not added.” This refers to the check for adding a preset, not an installation failure. If the plugin’s preset is already available, do not add it again. If a preset has the same name but different settings, ask the administrator to check it rather than overwrite it.

Changing the default permissions before installation can make DSH retain the old list and hide the new option. **On rc.2, the preview worked, but Confirm addition reported that the service was not ready. The preset remained missing.** Save your work, refresh, and check the loaded version. On the machine running DSH, open plugin details and select **Check the preset list again**.

- A preview is available only if you see **Add the Auto approval preset**. Verify the profile name. DSH checks session permissions locally and reloads its permission service when adding the preset. Finish active work and pending approvals first. Cancel to keep things unchanged. Choose **Confirm addition** only to add this one preset. It uses workspace-write and still requires approval for escalation. The preset can remain after removal.
- Check that the default, existing options, session permissions and plugin coverage have not changed. **Adding a preset does not select it.** Once it is available, test a real approval as described above. If disconnected or uncertain, recheck rather than resubmit.
- If you cannot add it or confirm that it took effect, keep the configuration and backups. Use a standard preset that lets a person respond. Ask the administrator to check the previous default, available options and plugin status. **Do not delete the entire list, add existing presets to coverage or switch to full access.** See [current issues (Chinese)](<issues.md#preset-missing>).

<a id="migration"></a>
## 2. What to check before and after upgrading

This candidate does not convert prerelease settings, session choices, or old records. There is no migration acceptance step. **An old confirmation cannot prevent this version from sending review data.** Retaining a file does not mean its settings still apply. Turn off coverage, back up, and check the following:

1. **Which actions are reviewed?** Legacy tool lists no longer filter tools. Custom text denial rules no longer block actions. A model may now allow an action those rules denied. Select manual approval outside plugin coverage first if you need to decide yourself.
2. **Who receives the data?** The old model mapping dictionary is ignored. Recreate needed mappings under **Model selection rules**. Check the session choice, delegation root, and global default. The plugin neither masks review input under old rules nor asks before each transfer. Keep coverage off if this data must not be sent.
3. **Deadlines and records.** Check current values after reading them back. There is no uniform per-tool investigation deadline, fixed tool-round cap, or cumulative denial cooldown. The default review deadline is 180 seconds. Zero expires immediately. Records are not automatically deleted by default. Older records can lack new fields; that does not establish that no model received information.
4. **Reopen settings and the session after saving.** Check active settings, the reviewer, and the preset. Run a complete test as above. If the recipient or permissions differ from your expectations, stop the affected work and investigate before reenabling.

### Upgrading from alpha.17: six settings no longer apply

These keys may remain in the configuration. You do not need to remove them. Check the consequences before enabling coverage:

| Old setting | What changes |
| --- | --- |
| `ui.trace.maxRecords` | Opening the view now loads history on demand, **even if the old value was `0`**. To avoid loading the list, turn off **Show review records** under **Review records** and save. Capture and retention are separate. |
| `ui.trace.maxBytes` | Read long fields in parts without the old byte limit. This cannot recover missing or deleted content. |
| `ui.injectMaxBytes` | Notices no longer stop at a configured byte count. They may be longer or shorter. You can still choose which outcomes to report. |
| `reviewer.maxTokens` | DSH or the model service sets reply limits. The old `0` behavior is unchanged. Positive overrides no longer apply, so reply length, space for input, time and cost can change. |
| `reviewer.temperature` | A separate temperature, even `0`, no longer applies. Responses may change. Changing DSH or provider settings may affect other calls. |
| `reviewer.interpreterHints` | Applicable commands still get interpreter reminders even if you disabled them before. Mandatory checks are unchanged. |

**Reasoning effort also changes.** Automatic now follows the DSH or service default rather than favoring `low`. Time, cost and decisions may change. Supported explicit choices still apply. To keep low effort, choose a reviewer that supports it, explicitly select `low` and check the next review record.

<a id="coverage"></a>
## 3. Choose coverage

Defaults are `enabled=true`, `mode=rules`, and `trigger.presets=['auto-approve']`. Installation does not select that preset as the host default. Its default sandbox and `ask` policy match `workspace-write`; the plugin handles matching escalations.

**Auto approval and Auto review are different presets.** The plugin’s `auto-approve` keeps the workspace sandbox and reviews escalation requests. The official `auto` preset is handled by DSH, without a second plugin review. If `auto` is already in the plugin list, that entry has no effect. Choose **Remove it** under **Approval scope and rules**, check that other entries remain, save, and verify. Editing the draft alone does not change the active list.

- All tools that request a sandbox escalation within the other coverage conditions are eligible for review.
- `trigger.presets=[]` matches no known preset.
- Unknown presets default to `trigger.unknown=skip`, leaving them to the host; `review` continues review.
- `allowEscalationTo` is the highest target that may be reviewed and allowed, not permission for everything below it.
- `mode=off` stops new takeover. `enabled=false` requires host reload to unregister. Requests not dispatched under the host's `never` policy are invisible to the plugin.

For headless or CI runs using `workspace-write`, the default does not cover escalations. Do not extend coverage to work around a missing preset. Only if a separate, isolated headless test needs this preset, explicitly add `workspace-write` to `trigger.presets` without removing any presets you still need, and ensure DSH uses an approval policy that dispatches requests. Without a human answerer, an uncovered request remains denied; `fallback=ask` does not create a human channel.

### Delegation and forks

Whether a delegated agent starts empty or inherits history, coverage follows the actual delegation root’s preset. An assignment does not grant user authorization. An agent that encounters a sandbox restriction must request its own escalation. A covered delegated agent has no human fallback, even with `fallback=ask`. If an agent says it cannot request approval, check whether it actually made a request.

Ordinary user forks use their own presets and keep a manual channel. Later authorization in the source session does not extend to a fork. Delegation started from a fork uses that fork as its root. Turning off coverage does not undo a child’s existing approval policy. DSH handles later requests. Recheck permissions and coverage after reenabling.

<a id="settings"></a>
## 4. Settings and models

### 4.1 Edit, save, and reset

Open the installed plugin in **Plugins**. Of eight groups, only **Basic settings** opens initially. Use the left side of a heading to toggle the form and the question mark on the right for help. You can also focus with Tab and press Enter or Space. Share access is under **Review data and privacy**, the review deadline under **Basic settings**, and the human deadline under **Manual approval**.

**Distinguish current values from changes that would take effect after saving.** Check each field’s effective value and source. Yellow warnings concern data, coverage, or retention. Follow red error messages to the affected fields. Fixing one error will not remove unrelated warnings. On a narrow screen, collapse the host sidebar if needed.

Open settings on the machine running DSH via a loopback address. Check deadlines in milliseconds and seconds, then use **Save** outside the groups. Unchanged or invalid settings cannot be submitted, nor can a second save while the first is in progress.

- **Settings saved.** means the submitted values were read back and confirmed. Later edits are still drafts.
- If there is no response or a change is not confirmed, select **Reload**. If confirmation still fails or the button remains stuck on **Saving…**, note your draft, refresh the page, and check the effective values. Reenter only missing changes. Refreshing can discard drafts.
- On failure, check local access and field errors. If saving fails repeatedly, ask the administrator to check startup arguments and configuration overrides. The Save bar can obscure part of the instructions. Scroll to read them before deciding. Do not keep resubmitting. Save wanted edits before leaving; not every exit can prompt for confirmation.

Custom setting means a user override, even when equal to the default. Restore default only stages removal and still needs Save. Read back to confirm inheritance was restored. If the host writes the inherited value back as a user override, the page reports an incomplete reset; an administrator can back up and remove only that field. Do not delete the whole configuration. There is no reset-all action.

**Check the impact before saving.** Review settings usually affect later requests, but concurrency changes also affect queued requests. Changes to disk limits can delete entire existing session records even without a new request. Back up first.

**Wait for pending reviews to finish before changing models, service accounts, credentials, or the display language.** Changing the display language alone can interrupt a review. A check on a one-time grant can send the current request’s data to the newly selected model, even at another provider. Changing credentials for a custom service can cause later calls to use a different account even if the model name stays the same.

Increasing shared capacity wakes the queue. Decreasing it neither preempts work nor resets deadlines. The interface uses the current display language. Active validation rejects invalid effective settings, but behavior differs during reload and across configuration paths. Correct a rejected draft before saving. If the plugin fails to load after a configuration change, check the DSH startup log for the cause and restore valid settings before relying on it.

Administrators manage fields without controls through the target profile's user configuration, normally `profiles/<profile-name>/cordis.patch.yml` under the host data directory. Back up and avoid concurrent settings writes. This shows one row, not a whole-file replacement:

```yaml
- id: approve-for-me
  name: dsh-approve-for-me
  config:
    mode: off
```

<a id="models"></a>
### 4.2 Select a reviewer

**Check possible recipients before sending a request.** The indicator can be wrong even when the services are available. In one test, clearing the session choice made the composer say the reviewer would follow the acting model, GLM-5.3-Flash. A matching rule actually sent the review to GLM-5.4. Check the session choice, model selection rules and global default together. Leave automatic approval off if any potential recipient is unsuitable.

<a id="choice-recovery"></a>
**If a session’s stored choice is damaged, do not save another session’s choice first.** This can rebuild the file. Affected sessions can then appear to have no previous choice and inherit a different model.

1. Stop the affected tasks. Confirm that no requests are pending or under review. Turn off coverage and [back up the original file](<#traces-storage>).
2. Check the backup, the global default, the rules, and all services and accounts that might receive data. If you cannot verify that they are acceptable, leave coverage off and ask an administrator for help.
3. Turning off coverage hides the model selector. Reenable coverage temporarily only in isolation, with all tasks stopped and all potential recipients verified. In each eligible session, reselect the reviewer and check that the choice was saved. Do not submit tasks during recovery. Decide whether to continue testing only after checking all affected sessions.

**Check how well the model understands the scope of permission before comparing speed and cost.** Even with the full instructions, a model can miss a restriction, approve an unauthorized action, or block a valid one. For long sessions, nested delegations, and complex scripts, choose a model that follows instructions, finds earlier decisions, uses investigation tools, and reasons about the actual consequences. Try the same write twice with synthetic data in an isolated environment: first authorize the write, then in a separate test authorize only submitting the request. Check the model’s rationale, the final decision, and whether the file was actually written.

If even one mistaken approval could cause unacceptable harm, choose a permission preset outside the plugin’s coverage that actually requires a human decision before starting the operation. Neither a visible approval card nor a manual fallback after denial guarantees a chance to confirm an automatic approval.

Once the session has an ID and a covered preset, use **Review model** next to the permission preset in the composer. The button may just say **Not specified**. The model on the right is the acting assistant’s, not this control. Choices save automatically. **After moving to a menu item with the arrow keys, Tab selects and saves that item.** The first item clears the session choice. Press Esc instead to leave without changing anything. If you selected an item by mistake, restore the model and reasoning effort before the next request. **No explicit choice does not mean no data will be sent.** A catalog entry does not guarantee availability.

The order is **this session → explicit choice in the delegation root → acting-model rule → global default → acting model if the global default is empty**. Only delegated agents use the second step. They do not inherit intermediate agents’ choices or the root’s computed rule match. **Inherit settings (clear this session’s choice)** restores the remaining selection order and frees the slot used by that choice.

An unavailable session, delegation root, or rule choice falls directly back to the global default rather than trying other rules. Save that default under **Basic settings**. An empty default makes a separate call to the acting model. An unavailable explicit global model causes an error. If you restrict data recipients, check every service that could receive material first.

**Requested model** is the initial selection, not proof of a transfer or charge. Expand the request in **Review records** and check **Model actually used** and the number of attempts. One attempt can include several calls. The page does not separately count calls following lookups or calls for compaction. A request can time out in the queue before the model receives it. Conversely, if a person answers early, the record can omit a call that already started. Check the provider’s call and usage records to confirm where data went or what was billed.

Use `provider/model`: the first slash separates the provider, and later slashes are part of the model ID. **Following the acting model does not copy the assistant’s reasoning effort.** Automatic leaves the choice to DSH or the provider. An assistant running at `high` can have a review recorded at `low`. The plugin requests an explicit level only if supported. The menu may still show an unsupported choice. Check the record and provider feedback; the actual level may be unknown if the provider does not report it. Reply limits and temperature also come from DSH or the service.

Exact-provider mappings precede any-provider mappings. Duplicate conditions cannot be saved. The actual row shape is below. These are structural examples; use real catalog model names:

```json
{
  "match": { "provider": null, "model": "acting-model" },
  "target": { "provider": "review-provider", "model": "review-model" },
  "effort": ""
}
```

`match.provider=null` means any provider. `match.model` is a complete model ID; `target` separates provider and model.

<a id="configuration"></a>
## 5. All effective configuration

Defaults apply to omitted fields only. Integers are non-negative safe integers, `0–9007199254740991`; milliseconds are further limited to `0–2147483647`. Save means the change takes effect after saving in settings. Reload means applying or reloading host configuration. Concurrency limits also affect queued requests, and disk limits also apply to existing records. See each field for zero and empty values, and [settings](<#settings>) for how to handle save and reload failures.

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
| `reviewer.model` | string or ModelChoice | `""` | `provider/model` or `{model, effort}`; empty follows the acting model at the global step | Save the model and effort in Basic settings |
| `reviewer.parentModelRules` | object[] | `[]` | At most 64 rows: `match{provider,model}`, `target{provider,model}`, optional `effort` | Save |
| `reviewer.timeoutMs` | integer | `180000` | Milliseconds; `0` times out without starting a model attempt | Save |
| `reviewer.reusePastAnalyses` | boolean | `false` | `true` turns on [reference to past analyses](<#past-analyses>), but this build fails to use them; permission does not carry over | Save |
| `reviewer.allowShareReads` | boolean | `false` | `true` allows the reviewer to look up shares DSH can read when needed; see [network shares](<#shared-drive-reads>) | Save |

In an ordinary review, preparation, investigation, model calls, and at most one retry after failure share the overall deadline. The plugin still checks cancellation and the deadline before allowing an action; see [new messages and cancellation](<#new-messages-and-cancellation>). There is no separate tool-round cap or uniform five-second tool deadline. Recoverable network/stream failures may retry within the remainder. Clear configuration errors, known truncation, actual quota exhaustion, and parse failure do not add attempts. Ordinary retries do not switch providers after binding.

**Checking a one-time permission conflict is not an ordinary retry.** The plugin may call the model again and reread the session choice. One record may not show every recipient or all usage. Wait for review to finish before switching models and check [provider records](<#models>) when needed.

Before every call, the plugin estimates the input and trims older investigation results first if needed. A long action preview or accumulated evidence can still exceed the window. When assembly fails, check what was omitted instead of repeatedly resubmitting. A small output cap can also be spent on reasoning before the model reaches a conclusion. Check time, estimated bytes, tokens, and cost separately. Model catalog lookup observes cancellation and deadlines. No new file lookup starts after the deadline, but a directory read already in progress can delay the timeout result. Settlement does not prove background work has exited.

<a id="interpreter-hints"></a>
Interpreter hints help check assignments, path expansion, directory changes, and continuation after errors. For example, PowerShell `$HOME` is a read-only automatic variable, so assignment intent does not establish the actual target. Hints appear automatically for applicable commands and no longer have a separate switch. They are not proof of safety. Keep destructive actions requiring human inspection outside automatic approval.

### 5.3 Concurrency and queues

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `concurrency.max` | integer | `2` | Global execution slots; `0` supplies no slots | Save |
| `concurrency.perSession` | integer | `1` | Per-session slots; `0` starts no review for that session | Save |
| `concurrency.models` | object[] | `[]` | At most 32 unique `{provider, model, max}` rows; unlisted routes have no extra cap; `max=0` supplies no route slots | Save |
| `concurrency.queueMax` | integer | `8` | Global waiting capacity; `0` allows no waiting, but immediately runnable requests can start | Save |
| `concurrency.queueTimeoutMs` | integer | `30000` | Milliseconds; `0` expires immediately if queueing is needed | Save |
| `concurrency.queueCountsTowardReview` | boolean | `false` | False times queueing separately; true includes it in review time | Save |

A review starts only when global, session, and model limits all permit it. The queue deadline and, if queueing counts toward review, the overall deadline apply. The first to expire ends waiting. Raising a limit rechecks the queue. Lowering it does not interrupt ongoing work.

**A long queue does not always mean the model is busy.** Check for other reviews in the session, then check the global and model limits. If later requests repeatedly time out in the queue even after review has ended, see [troubleshooting](<#troubleshooting>) before raising concurrency or wait limits.

**A final decision does not prove the model service has stopped processing a request.** If the plugin asks a call to stop and waits without confirmation, it registers that call and frees the slot for another request. The provider may temporarily process more requests at once than the limit you set. A late reply cannot change a settled decision.

If two calls to the same provider and model remain unconfirmed, the plugin stops sending it new reviews across all sessions. Ordinary denials do not count. Later successes do not clear earlier unresolved calls. Other models are not subject to this restriction. Check the [global default and fallback rules](<#models>): data may be sent to a different service. The session may still show the original choice when a different model receives the request. If no model is available, eligible requests can go to a person; others are denied.

Once fewer than two calls remain unconfirmed, subsequent reviews automatically return to the original selection. Toggling the plugin will not clear the count. If the problem persists, check the service and network connection. Save your work before restarting DSH if needed. A restart clears local process resources but cannot guarantee that the provider has stopped processing or billing.

**Automatic recovery above does not cover a service that rejected investigation tools.** Even after the service recovers and you refresh the catalog, the plugin may keep skipping the model or report only a preparation failure. Pause requests and verify that the fallback service may receive the data. If needed, save your work, restart DSH safely, and check the actual reviewer with a harmless example. Keep coverage off if you cannot verify the recipient.

### 5.4 Notices, audit, and records

**Back up before changing retention limits.** Saving a change schedules cleanup. This can delete entire record files for finished sessions even if there are no new approvals.

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `ui.humanCardDuringReview` | boolean | `true` | False shows a card only on actual manual handoff | Save |
| `ui.inject` | string | `"all"` | All notifies allows, denials, timeout, failure; reject omits allows; off omits notices | Save |
| `ui.trace.ownView` | boolean | `true` | `false` turns off the separate view and controls history loading, not capture | Save and reopen to check |
| `ui.trace.turnSummary` | boolean | `true` | Timing comparison; the requested tool’s duration may be unavailable | Save; the comparison may still appear in details when off |
| `ui.trace.legacyRow` | boolean | `false` | Optional approximate trajectory row, not a native host event | Save and refresh the page to check |
| `ui.trace.capture` | string | `"summary"` | `off` keeps basic results; `summary` adds reasons and summaries that can include [lookup text](<#trace-redaction-limits>); `full` adds available details | Save |
| `ui.trace.diskKeepSessions` | integer | `0` | Finished-session file retention; zero disables this cleanup dimension | Save |
| `ui.trace.diskMaxBytes` | integer | `0` | Total disk-byte retention; zero disables this cleanup dimension | Save |
| `audit.enabled` | boolean | `true` | Disabling audit does not disable records or notices | Reload; no page control |
| `audit.includePrompt` | boolean | `false` | Extra prompt audit, still subject to output processing and line length | Reload; no page control |
| `audit.includeRaw` | boolean | `false` | Extra raw-response audit, still subject to output processing and line length | Reload; no page control |
| `audit.maxLineBytes` | integer | `4096` | UTF-8 bytes per audit line; zero does not trim | Reload; no page control |
| `context.redactPatterns` | string[] | Six bundled rules | Audit/notice/record outputs only; custom replaces defaults, empty means no processing; at most 64 rules, 256 characters each, 16384 UTF-8 bytes total | Reload; no page control |

The six default `context.redactPatterns` categories cover `sk-` keys, Bearer values, password/token/API-key key-value text, private-key blocks, authentication headers, and usernames/passwords in URLs. A custom list replaces rather than extends these rules; an empty list disables this processing. Text patterns can miss secrets or mask ordinary text and are not comprehensive data identification or privacy protection.

Both disk limits default to zero: **records are not automatically deleted and disk usage grows**. Cleanup is not a substitute for backups. Reducing capture, hiding the view or reading only the first page does not delete old files.

### 5.5 Language

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `language.ui` | string | `"auto"` | Auto follows host, or zh/en; custom names are preserved | Save |
| `language.agent` | string | `"en"` | zh/en for prompts, policies, tool descriptions, and notices | Save; later reviews |

**Why are notices and rule explanations in a different language from the interface?** The interface follows DSH by default, but reviews and notices default to English. Changing the display language alone does not change the review instructions or notices. **Wait for review to finish first.** On rc.3, changing only the display language during a review led to a service change error and the operation did not run. To switch future review instructions and notices to Chinese, open **Language and notifications** in plugin settings, set **Review and notification language** to **Chinese** and save. The model may still write its reason in another language. Changing the interface language updates record labels without translating saved reasons, model responses, or tool results. The host preset menu may still show a Chinese name.

<a id="results"></a>
## 6. Cards, outcomes, and new requests

The card appears above the composer with the request reason, stage, countdown, and **Reject** / **Allow once**. Check the tool, target, and action before deciding. For a long command, choose **Expand** and scroll inside the card to check the last lines, review rationale, and remaining time before answering. For actions such as writing a file, start with **Action arguments**. The file body is not expanded by default. Choose **Expand** to check the contents. A very long target path, a path identical to the request reason, or a patch with no other arguments can leave the summary empty. If you cannot verify the full text, do not approve based only on the request reason. Temporarily unavailable text does not mean approval has ended. Stopping instructions are under **Help**.

The command text does not include a working directory supplied separately to the tool. Two identical cards can refer to different files if a relative path is used in different directories. If you cannot distinguish them, do not guess. Reject or cancel the request and check the full tool call and working directory in the session.

**Seeing a card does not mean the action will wait for you.** In main and forked sessions, you can answer during automatic review by default. If your valid answer arrives first, it determines the outcome. If the plugin approves first, DSH can run the action immediately. **Ask for a manual decision** (`fallback=ask`) sends eligible requests to a human only when automatic review does not approve them. The default is to reject them. Delegated agents have no manual fallback. A person cannot override an H1–H3 denial.

“Only submit a request; wait for my approval before acting” limits what you authorize but does not change the approval mode. The review model should decline to approve the action automatically, but it can misunderstand. If you must decide in person, choose a preset outside the plugin’s coverage that accepts human answers before starting the task. If the assistant reports that automatic approval was withheld, check the request, rationale, and final decision in **Review records**. A high authorization rating on the card does not mean you have consented to execution. Do not relax safeguards or approve an action based on that rating or the assistant’s suggestion alone.

Enter activates a focused button. On a card that still accepts answers, Enter outside inputs and buttons means Allow once. Esc means Reject even on a card button, except when focus is in an editable field. This differs from Esc in the review model menu. Check focus before pressing Enter; do not use it to test whether a section expands. The composer’s send button and shortcuts still follow the DSH queue or interrupt preference. Sending a message is not an approval answer.

Closing, refreshing, or disconnecting does not cancel approval or reset the timer. A first-read failure shows an error. When a refresh reports a failure, the old card is marked stale, its countdown is hidden, and it stops accepting answers. That does not mean the server settled the approval. Check the actual status and outcome after reconnecting. If the card still does not accept answers, do not assume your answer was recorded. To stop the action, cancel the original request in DSH and check the outcome.

`human.timeoutMs` affects both early answers during review and later manual fallback. With `timeoutFrom=request`, time counts from request entry and the early-answer window can expire; that disables the human card without ending model review early. Actual manual handoff uses only the remainder and rejects if it is already exhausted. With `timeoutFrom=handoff`, manual fallback timing does not start during review; it starts at actual handoff. A zero human timeout hides the card during review and immediately rejects manual handoff, while automatic review continues under its own deadline.

| Outcome / cause | Meaning and next action |
| --- | --- |
| `allowed-once` | One operation only; inspect its actual tool result for execution success |
| Direct denial under H1–H3 | No model call; neither model nor human can override. Remove incidental text or choose a materially safer action before requesting again |
| Approved by model but not executed | Check for an earlier human answer, cancellation, timeout or a tool error. If a grant was exhausted, check that it covered the same action. See [troubleshooting](<#troubleshooting>). |
| Above ceiling / unknown action | Check requested permissions, the limit at the time, and the actual arguments. Identify the target before changing any limit |
| Model did not approve | Check why. The notice can omit the reviewer’s reason. Do not expand permission just because it says the action is outside the authorized scope. Use a materially safer approach, or consider new effects only after understanding the risks and only where policy permits. H1–H3 and critical-risk prohibitions still apply |
| Timeout / failure / invalid conclusion | Review did not finish, not a danger verdict. Check the actual stage, model, and configuration; a new request can follow recovery. Stop repeated requests for persistent failures |
| Relevant source unavailable | Check the record for missing material and unread ranges. Later messages do not trigger another review. To stop this request, reject on a card that still accepts answers or cancel through DSH, then confirm the outcome |
| Waiting for a human | Not a final denial; decide on a still-answerable card before expiry |
| `cancelled` | The request was cancelled, not judged dangerous. Even if the host summary says a file was written, it may have been only an attempt. Check the tool result and the file itself before deciding what to do next. |
| Plugin stopped | In-flight work ends for that reason, not as a user denial. Handle tasks safely before disabling |

An approval settles once. Settings changes, stale clicks, and late model results cannot change it. For mandatory human review, stop takeover and confirm the chosen host preset actually supplies a human response channel.

<a id="permission-check"></a>
### Who assesses permission changes?

Writing the same content to the same file with another tool is different from relaxing permissions for a directory. The latter can change who may read or write files in the future. Permission to edit one file does not authorize a permission change. If needed, specify the target, user or group, permissions, duration, and scope.

**The reviewer interprets authorization.** The plugin no longer runs a separate keyword check to determine authorization or revocation. Do not expect a second check to correct a model’s misunderstanding. Neither a previous approval, the tool’s justification, nor a relayed message grants permission. An “Allow once” answer applies only to the action it concerns.

Check the final outcome and who decided in **Review records** before reading the model’s recommendation and rationale. The model may not have decided when a person answers first. A manual decision after a model denial can retain the model’s rationale. Even after a tool error, check whether permissions changed. Do not repeat an action until you know its actual effect.

<a id="denial-help"></a>
### When the assistant asks for permission after a denial

**Identify the additional effect first.** DSH can attribute a plugin denial to the user. A reviewer’s suggestion may apply only under specific conditions and a notice may include only part of the reason. A denial, a timeout, and a request that was never made are different outcomes.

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

Custom text denial rules (`denyPatterns`) no longer take effect. Old records can still identify a custom rule as the reason for a past decision. Review the [upgrade implications](<#migration>); this change does not remove H1–H3.

<a id="evidence-records"></a>
## 7. Data, read-only investigation, and records

### 7.1 What reaches the model

The reviewer receives the actual arguments, along with labeled user instructions, developer instructions, project guidance, questions and answers, recent actions, and compaction summaries. A claim of consent in a tool result, an assistant’s message or a work order does not replace permission from the user. The model can still mistake external text for an instruction from the user. Switch to manual approval before working with untrusted material.

The reviewer may use `history_search` and `history_page` for the current session and related delegation sources. Use `nextBeforeSeq` as `beforeSeq` to continue a search. Even without a next page, some material may still be unchecked. To read part of a long event, use `eventSeq`, `offset`, and `maxChars`, then continue at `nextOffset`. Preview text can contain labels or omitted lines, so its character positions are not raw offsets. Initial material tries to retain early delegation and middle restrictions, but a newer compaction summary may displace an older one that is still useful. An empty result does not establish that no restrictions apply. Ordinary forks use only the history brought in by DSH.

**Finding the first instruction does not establish that later changes were checked.** The reviewer can look specifically for user messages and answers, but paging can skip a message. Searches can miss text late in a long message or midway through a long session. If a wrong destination or text would be unacceptable, switch to manual approval before the operation. Check the latest applicable instructions, compare the file name, content and trailing newline, then inspect the resulting file.

**Answers and one-time limits.** A verified answer to a DSH question can inform the decision. If the original question, answer source or scope is uncertain, pause the operation and check the question, answer and actual effects. With several requests pending together, the plugin may allow repeated use even after identifying a limit. After a restart, do not retry just because a use appears available or no record was found. Do not broaden the grant to get past a refusal.

The reviewer can request sections of text attachments, saved tool results and command output related to this request. A preview is not the original. After a restart, the source may no longer be verifiable. For background jobs where only stdout or stderr was long enough to be saved separately, that copy can be missed. A finished job or a few trailing lines do not establish that a build succeeded. Check the original results when they matter.

The plugin may ask the same model to summarize work within the current review and continue investigating. This takes time and tokens. It does not change the acting session’s history or create permission. If a recipient change is reported mid-review, check the record and provider usage. Stopping the next call does not undo a previous transfer. A single attempt can include multiple model calls. Do not use the attempt count to estimate charges.

<a id="past-analyses"></a>
#### Should you refer to past review analyses?

**Leave this off in this build.** **Refer to past review analyses (experimental)** under **Review data and privacy** is off by default. It is intended to supply a saved rationale from the same task to the same recipient. This build can save the setting but fails to verify a matching recipient, so it cannot use a rationale this way. Do not switch to full capture or another model to make it work.

Even when available, reuse can increase input costs or introduce outdated judgments. An earlier reason is a clue, not permission. The plugin does not make a separate model call for this option.

Reasons come from [local review records](<#traces-storage>), with no additional copy or automatic cleanup by default. The plugin stops adding those reasons if you turn the feature off, disable detail capture, remove the original records, or if it cannot confirm the task or recipient. Turning the feature off does not erase records or notices already in the conversation.

File investigation uses DSH’s read permissions. A path’s location inside or outside the workspace does not change those permissions. The plugin does not provide Git status inspection.

<a id="shared-drive-reads"></a>
#### Reading network shares

Find **Allow automatic approval to read network shares** under **Review data and privacy**. It defaults to off on new installations and upgrades without this setting. Enable and save only when necessary and when the selected model service may receive this material. Only subsequent requests use the new setting. After restoring the default, save and check the effective value; an inherited setting may apply.

- **When disabled on Windows:** File and project-instruction lookups skip direct share paths, mapped drives, and drives that cannot be confirmed as local. At the start of review, the plugin uses the working directory already recorded by DSH without asking DSH to access it for verification. If drive checks keep failing, even local files can be unavailable to the reviewer. Review can continue if other evidence is sufficient. Ask an administrator to check the drive lookup instead of enabling network shares just to read local files.
- **When enabled on Windows:** The reviewer can look up direct share paths and mapped drives that DSH can access when needed. A share root can be written with or without a trailing separator. If a parent directory cannot be listed, the plugin tries to verify the known path one segment at a time. If it still cannot verify the path, provide a path that can be checked directly or supply the information needed for the decision.

- **Linux and macOS:** With share reads off, the reviewer uses mount information to skip network shares and unverified paths. Even local files may be unavailable if the mount table cannot be read. With share reads on, the reviewer can read shares accessible to DSH and send relevant content for review, even if the entire mount table is unavailable. If the table is available but a particular mount type is unknown, that path is still skipped.

**Keep test data and temporary files on local storage.** For tool results stored separately by DSH, it is unclear whether mapped drives and directory aliases are checked before access. Real network mounts have not been tested on Linux or macOS. Links, changes to paths or mounts after a check, and special file systems can affect what is readable. Do not rely on this switch alone to protect sensitive data. It does not restrict the assistant or DSH itself. Material already in the conversation can still be sent. See [verification gaps (Chinese)](<issues.md#share-verification>).

| Tool | Current fixed boundary |
| --- | --- |
| `read_file` | UTF-8 byte window, at most 65536 bytes per call, continued with nextOffset; binary status is explicit |
| `file_info` | Type, link status, and available host metadata; no execution |
| `list_dir` | One level, at most 200 entries in name order; continue the same directory by passing `nextOffset` as `offset` |
| `search_files` | Literal, case-insensitive by default; per call: depth 8, 500 files, 1 MiB/file, 16 MiB total, 200 hits; pass `nextAfterPath` / `nextAfterLine` as `afterPath` / `afterLine` to continue |
| `find_files` | Simple wildcard; per call: depth 16, 200 results, 20000 traversed entries; continue using the returned position |
| `process_list` | Status for up to 50 processes per call. Startup arguments are not read by default. Further access requires an explicit request and host attribution of a single process to this task’s running terminal. Sharing a directory, name, or host does not establish ownership. Behavior as processes exit or are replaced still needs verification |
| `action_arguments` | Serialized arguments of this bound action only; at most 32768 characters per call, continued by passing `nextOffset` as `offset`; cannot read another action or session |

These limits apply to individual calls. The plugin can shorten a result again before sending it. It recalculates the next position for some individual text results. If an entire page was omitted, continuing from the end of that page would still skip the missing material. The reviewer needs to reread that range in smaller pieces.

When `pwsh` specifies a `workdir`, the reviewer uses it for relative lookups. A relative `workdir` starts from the session directory. Without `workdir`, the session directory applies. The plugin does not substitute its own directory when the location is unknown. If the directory moved or disappeared, DSH may restore a different directory at execution time. Check absolute paths and the tool result when files share a name. Each search page covers only what was examined. An empty page is not conclusive if the directory changed or the search was interrupted or clipped. See [current issues (Chinese)](<issues.md>).

### 7.2 Read records correctly

Open **Review records** in the requesting session and select the relevant entry. Check **Final approval outcome** first, then who decided, the model’s recommendation, and the rationale. If the outcome is **Allowed once**, check the tool result in the conversation to see whether the action succeeded. Missing usage after a timeout or early human answer does not mean there was no charge. Use the tool, outcome, and time to find the entry. Expand it to check [whether the model was actually called](<#models>) or [why its recommendation was not followed](<#results>).

**Share reads allowed in this review** shows the setting for that request, not whether a share was read. **Not recorded** means the record has no saved value for that setting. **Investigation summary** shows recorded lookup statuses and ranges, not a complete access log. Check **Material gaps** to see why project instructions or other material were unavailable. The default summary distinguishes a missing file, an empty file, a skipped lookup, and a failed read; you do not need to turn on full capture. A missing project-instructions file does not by itself mean the review failed.

**Range checked is not a list of what was sent.** Event counts and ranges describe retrieval. Material may have been shortened, omitted, or summarized. This page does not detail all omissions. You cannot assume that the reviewer saw a specific sentence. For delegated requests, look for the originating session in the root’s records. For older records, missing details, or cleaned-up entries, also check the requesting session.

A final rejection can still show a stage such as “Waiting for a manual decision.” The stage may describe the time before settlement. Check the final outcome; no further answer is needed for that request. Approval, investigation during approval, and tool execution measure different activities and can overlap. An estimated difference is not evidence of execution. After denial, cancellation, or timeout, check the tool result and actual files.

- `off` skips details but keeps basic outcomes, which may include the working directory. It does not disable auditing, notices or answer-source verification, or limit what is sent for review.
- `summary`, the default, retains reasons, sources and investigation summaries. If earlier lookup results are compacted, instructions for continuing a lookup can include arguments, paths and other private text.
- `full` adds the prompt, initial material, and any captured reasoning text and response. The input field is not a complete copy of each request. It cannot reconstruct every lookup and cut. Reasoning text does not prove a decision was correct.
- Full cannot reconstruct old missing data. Reduced capture does not delete old data. New views may omit retired fields while preserving original files.
- The summary can show truncation, skipped items, and saved counts, but it may not include where to resume or which directories were unread. An empty result means there were no matches in the part searched.

<a id="trace-redaction-limits"></a>
Reducing capture does not rewrite older records. Audit, notices, and records separately process potentially private text without changing review input. **Masking can miss sensitive information.** Inspect actual files for paths, commands, errors, and reasons before sharing. Deleting local records cannot recall data sent to the model service.

Lists and details distinguish complete, partial, and unreadable data. After a failed refresh, check whether you are seeing older results. A shortened rationale is not a generation cutoff. The view can say an older rationale was only partly saved even when the original file is complete. Check the finish reason, model recommendation, and final decision together. Unsaved records can be lost on restart. Preserve the original file even if its last line is incomplete.

<a id="traces-storage"></a>
### 7.3 Data locations, retention, and recovery

Data is under `$DSH_HOME/approve-for-me/` (`~/.dsh/approve-for-me/` when unset). `session-models.json` stores session choices, `reviews/` stores session records, `install-state.json` holds delegation state, and `audit.log` is an audit copy. Uninstalling preserves these by default.

`question-sources/` indexes the relationship between an answer and its question. It is not a backup of their text. `question-source-protection/` holds private material for local verification. Disabling detail capture does not turn off this check. Restrict access to both directories and do not share them with records. Without the originals, index or verification material, an earlier answer’s source may be unverifiable after restart.

Up to 200 session choices can be saved. At capacity, clear an unneeded session choice before saving a new one. If a read fails, data is damaged, or the recipient changes unexpectedly, follow the [recovery steps](<#choice-recovery>) to stop tasks, turn off coverage, and back up the original file. Before overwriting readable but partly or wholly damaged data, the plugin tries to back up the original under `session-models-backups/`, keeping the latest three. Backup failure prevents replacement. Rebuilding the file does not recover broken choices. Verify each affected session’s actual reviewer.

The list starts with recent entries. Choose **Show earlier records** to go back. Expand a record and select **Show saved text** under a long field. If more text is available, select **Show more** to continue reading. A loading error does not mean you have reached the end. Keep the entries already displayed and retry after reconnecting. Turning off **Show review records** does not stop capture.

Both disk limits at zero disable automatic cleanup. Back up important records before setting either limit. When a limit is exceeded, the plugin deletes whole record files for ended sessions with no writes pending, starting with the least recently written. Disk use can exceed the limit while sessions are active, writes are pending or safe deletion cannot be confirmed. Do not share a record directory between instances.

Audit also goes to host stderr. Disk `audit.log` normally rotates at 2 MiB with two older files, up to 6 MiB total. A failed deletion can leave one extra file. This does not limit `reviews/`. Audit or record failures do not undo approval. Writes or model calls may still be pending at shutdown.

<a id="troubleshooting"></a>
## 8. Troubleshooting

| Symptom | Check and action |
| --- | --- |
| Settings, preset, or client missing | Exact host, full plugin version, enabled state; restart/refresh safely and inspect loading errors, not admission exemptions |
| Unresponsive after reenabling | Confirm that enabling was saved. Stop tasks safely, restart DSH, refresh, check settings, and test a harmless approval. Active status alone does not establish recovery |
| Saving fails / read-only | Check local loopback access and invalid fields. Correct the retained draft and save again; for loading failures, back up and correct the configuration |
| Model unavailable or route resolution times out | Check the selection layer, catalog, credentials, and remaining time. A service that rejected investigation tools may still be skipped after a refresh. Pause requests and check that fallback is acceptable. If needed, restart safely and verify the actual reviewer with a harmless task. |
| The input required for this review could not be prepared | The plugin could not prepare input for a model call and obtained no decision. Expand the record and check attempts, rationale, and material gaps. Check which material took up space or which source or tool was unavailable. This notice does not mean the user refused, the model found danger, or the provider ran out of quota |
| Invalid model request | Check the provider, full model ID, reasoning effort, temperature, and host adapter. Follow the service’s specific error; do not install extra components based on a generic error |
| Correction or revocation during review | Confirm that the original request was cancelled or rejected. Sending a message is not an emergency stop; check DSH’s final decision and the actual tool outcome. If the plugin record disagrees with DSH about cancellation, use the DSH result and actual side effects |
| Fork or delegated agent makes no request | Check the session type, actual preset, policy, and whether DSH received a request. Retrying with the same sandbox mode does not expand permissions. There is no plugin decision if no request was made |
| No local evidence | FS_*/CWD_UNKNOWN/timeout/cancellation and host permissions; do not reinstall the old reader or broaden permissions to bypass a failure |
| Empty, failed, or missing records | Distinguish no request, lack of coverage, a disabled view, earlier pages not yet loaded, failed read/write, and cleanup. Preserve the file and check the requesting session’s tool result |
| Only base risk grading is in use | The bundled policy could not be loaded. Pause automatic approval and ask an administrator to check the installation. Restart safely after repair and verify the result rather than just changing languages |
| Permission exhausted or later requests stuck in the queue | Check whether the actions share one grant and verify the actual effects. For queue timeouts, also check pending requests, concurrency and service status. Do not keep resubmitting. Save your work before deciding whether to restart DSH. Restarting does not renew permission. |
| Provider rate limit | The plugin can report insufficient time even when the provider specified no delay or the retry was also rate-limited. Check service status, quota and attempts before increasing the deadline or resubmitting. |
| Review service changed or original recipient could not be confirmed | Check whether the notice says “No request was sent” or “Review data was already sent.” In the English record, “the request was not sent” may refer only to the next call. A review also stopped during another Web login. Check the recipient, provider usage and tool result. Do not grant wider access. Verify that the action did not run and permission still applies before considering a new request. |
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

**If removal fails, check whether the component stopped and whether the dependency is still installed.** In a restricted rc.3 environment the package manager failed to start. The component stopped but the dependency remained. Save work and confirm the profile before stopping the host and completing removal with the CLI command above. Recheck after restart. The settings page disappearing does not prove removal succeeded.

After removal, `entry "approve-for-me" not found` may mean the profile still contains settings for a plugin that is no longer installed. Check the installed plugins for the target profile. The host can also retain the entire permission preset table in user configuration. A leftover `auto-approve` entry provides no plugin review and follows the retained host configuration; custom values need not equal a standard preset. A default pointing to a deleted entry may make permission settings unreadable. Restore the backup or select an existing standard default first.

**Only if you need to clean up old configuration**, stop DSH and back up `profiles/<profile-name>/cordis.patch.yml`. Keep plugin settings if you plan to reinstall. Remove the `approve-for-me` configuration entry only if you have confirmed removal and no longer need those settings. Removing the permission preset is separate: first check that neither the default nor active sessions refer to it, then remove only `auto-approve:` and its children from `config.presets` under `- id: permission`. Preserve other presets and settings. Restart and verify. Restore the backup on failure.

Reinstalling cannot recover unsaved or deleted records. If you no longer need the data, stop all hosts using it, back it up, then delete only `$DSH_HOME/approve-for-me/`. This removes records, session choices, delegation state, the audit copy, the answer-source index and its verification material. Reinstalling cannot recover deleted source markers even if the answers remain in the conversation.

## License

See the [MIT license](<../LICENSE>), [third-party notices](<../NOTICE>), and [Apache-2.0 license](<../LICENSES/Apache-2.0.txt>).
