# User reference

[中文](<user-reference.md>) · [English home](<../README.en.md>)

This reference applies to `0.3.0-alpha.22+dsh.0.3.0-rc`. **This is an unpublished test candidate; try it only with synthetic data in an isolated environment.** The mechanisms described here are in sync with the approved requirements and design, and still await independent verification and live checks on all four RC hosts. Record the full commit or archive digest when installing, reproducing, or rolling back. Read the [usage boundaries](<#known-issues>) and [current issues (Chinese)](<issues.md>) before enabling it; see the [changelog](<../CHANGELOG.en.md>) for version changes.

| Task | Entry |
| --- | --- |
| Install, update, check the source | [Installation](<#installation>) |
| Upgrade from an older build and check retired settings | [Upgrade changes](<#migration>) |
| Choose coverage | [Coverage](<#coverage>) |
| Save settings and choose a model | [Settings](<#settings>) · [Models](<#models>) |
| Look up defaults, ranges and zero values | [All configuration](<#configuration>) |
| Human decisions, cancellation, denials and failures | [Outcomes](<#results>) |
| Data sent, investigation, records and retention | [Evidence and records](<#evidence-records>) |
| Troubleshoot, disable and recover | [Troubleshooting](<#troubleshooting>) · [Uninstall](<#uninstall>) |

<a id="known-issues"></a>
## Before use

The plugin should review only local sandbox escalations that reach the DSH approval channel within coverage. Actions that never trigger approval under full access are outside its protection. When the plugin cannot confirm local execution, it returns the request to the host; remote approval is not supported in this build. **Before using remote execution, turn off coverage, verify the effective value, and let the host handle requests.** Using a remote browser to operate a local DSH does not make a tool run remotely.

**What information is used for review?** The commands, relevant conversation, and file contents needed for a decision are sent to the actual review model service. They are no longer masked by the plugin before review or confirmed on every transfer, and may include private information, passwords, or keys. Material outside the workspace that DSH may read can also serve as evidence. Confirm the model service is suitable for this content before enabling and control host read permissions; `fallback=ask` happens after automatic review and cannot stop data already sent.

**Approval can execute immediately.** Models can misjudge or be influenced by untrusted content. The plugin does not add a keyword-based second check after the model approves; see [permission changes](<#permission-check>). [Mandatory rules](<#command-checks>) reject directly without a model or human. When a wrong approval is unacceptable, select a standard preset outside plugin coverage that a person can answer.

The [network share setting](<#shared-drive-reads>) controls only the reviewer’s own file lookups, not DSH’s own reads or material already loaded into the conversation. If a project instruction on a share must not reach the selected model, use a local workspace without that instruction or a standard preset outside plugin coverage.

Try the plugin only in an isolated environment that can restrict file, process, and network access, and only with synthetic data. If the model separately reads session state saved by the host and the host permits it, it may reach replies from other tasks. Creating a new session or changing `DSH_HOME` does not change host read permissions. See [current issues (Chinese)](<issues.md>) for other limits and unverified items.

### New messages and cancellation

A review uses material already in the task context when DSH received the escalation request. Messages still queued do not enter this review. Once DSH processes a message, its restrictions apply to later related requests. Current file and process state can still be checked during a review.

**Stop related tasks first when narrowing or revoking authorization.** State the objects, allowed actions, and counts involved. Operations already executed are not undone by revocation. Check pending actions, tool results, and actual permissions item by item.

**Sending a message is not an emergency stop.** To stop a pending decision, click **Deny** on a card that can still be answered, or cancel the original tool request in DSH and confirm the result. An ordinary queued message may be processed only after the review ends. When the assistant receives “handed over for a human decision,” the review may already be over. That message only says the request was handed over, not that an answer is still expected. Check the final outcome and tool result first: even after an allow, the tool may not have started. Do not approve again. Closing, refreshing, or disconnecting the page does not cancel server-side review; a late message cannot revoke a settled allow. Actions that must always be checked in person belong in a host workflow outside plugin coverage with a working human answer channel.

<a id="installation"></a>
## 1. Install, update, and confirm

### 1.1 Version and environment

| Item | Current requirement |
| --- | --- |
| Plugin | `0.3.0-alpha.22+dsh.0.3.0-rc`. Builds with the same version can differ; check both the commit and the archive digest |
| Host | DSH `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, or `0.3.0-rc.4`; no other version |
| Node.js | `^24.22.3 || >=26.13.1`; check with `node --version` |
| Install tools | pnpm available to the target DSH; packaging from source also needs npm |

`+dsh.0.3.0-rc` identifies the compatibility line and does not take part in SemVer precedence. The plugin uses the host file service. The `@deepseek-ai` packages `dsh-app-boot`, `dsh-official-bundles`, `dsh-llm`, `dsh-typert-protocol`, `dsh-user-approval`, `dsh-sandbox-policy`, and `dsh-permission-presets` must match the target DSH version from the same installation tree; Cordis must satisfy `~4.2.0`. Do not relax version checks or install a second copy of interface packages.

### 1.2 Prepare for installation or update

This candidate is unpublished and cannot be installed from an older GitHub branch. Install from a verified local archive or this candidate’s source. Use either Web or the command line. Confirm the target instance, data directory, profile name, and dependency source first; the examples use `web`. Official installation channels call the package manager and may access package sources, write caches, and change that profile’s dependencies. A local load result does not prove Desktop or every installation channel has passed verification.

**Restarting interrupts work.** In the installed build, turn off coverage and save (set **Enable automatic approval** to **Off (DSH handles approvals)**, i.e. `mode=off`), switch the default preset and active sessions back to standard presets, and wait for tasks to end or stop them safely. Back up the target profile, old archive, and [plugin data](<#uninstall>), and check [upgrade changes](<#migration>). Restart a service deployment safely from outside the service process tree.

Follow the [home-page installation steps](<../README.en.md#install-web>) to verify the new archive. If the host does not allow overwriting an existing installation, do not load two versions at once. Once the backup is verified, [remove the old package](<#uninstall>) from the target profile while keeping settings and records, then install the new package. If the new package does not load properly, keep a standard preset and restore the matching old package and configuration.

<a id="install-script-approval"></a>
### 1.3 Source directories, local packages, and installation failures

**Already have a verified `.tgz`?** Confirm the command line targets the intended isolated instance, then run `dsh plugin --profile web add --ignore-scripts --save-exact` followed by the archive’s full path (quoted if it contains spaces), and check the installation in the next section. There is no need to clone the branch or repack.

With a clean copy of this candidate’s source, check `git rev-parse HEAD` and `git status --short` in a separate deployment directory. Stop if there are unknown changes. Do not link a work tree that is still being edited into a regular instance. To install from a directory, install direct dependencies in the source root, then hand it to DSH:

```powershell
npm ci --omit=dev --legacy-peer-deps --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
dsh plugin --profile web add $PWD.Path
```

`--legacy-peer-deps` prevents npm from installing another copy of host interface packages; the host must still provide matching versions. `npm ci` rebuilds dependencies in the current directory, so run it only in a dedicated copy.

You can also make a local archive from the source root; the product has no build step:

```powershell
$package = (npm pack --ignore-scripts --json | ConvertFrom-Json)[0]
if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
dsh plugin --profile web add --ignore-scripts --save-exact (Join-Path $PWD.Path $package.filename)
```

The first command packs locally; the last changes the target `web` profile’s installed content and does not publish to a package source. Keep the archive and do not move or overwrite it; the profile may reference that path directly. Save the commit and SHA-256 of the archive for rollback.

If the package manager cannot write the profile or cache, check the account running DSH and the target directory permissions first. Do not fake a successful installation by copying files by hand. The plugin does not need `koffi` or a separately approved build script. If another dependency requires running scripts, confirm the package name, version, source, and purpose before deciding through the host flow; scripts run with the host account’s permissions.

### 1.4 Restart and first checks

1. Restart the host safely and reload the page.
2. Open **Plugins** → **Installed** → this package and check the full version and settings form. Settings have four groups: **Core settings**, **Safety & appearance**, **Concurrency & model rules**, and **Records, language & notices**.
3. Verify that the `auto-approve` preset exists, but keep a standard preset for now. The host menu may show only “自动审批”; plugin settings support both languages. This preset differs from the host’s experimental `auto` preset.
4. Confirm ordinary sessions work. In an isolated test environment only, check [upgrade changes](<#migration>), the review model, and coverage. If DSH was started while the plugin was disabled and you enable it from the manager, you may need to save your work, restart DSH, and refresh before the plugin service is usable; the page reports when a restart is needed. If `mode=off` was saved earlier, set **Enable automatic approval** back to **On** under **Core settings** and save. Changing only the permission preset does not restore coverage.
5. Create a session and choose **自动审批** (`auto-approve`). For example, ask the assistant to group several synthetic orders into a new file you authorized outside the workspace but still inside the isolated test directory. Confirm that an escalation was actually requested, then check the final outcome, model response, tool result, and totals. An ordinary write inside the workspace may not need approval; an allow does not prove execution succeeded.

On load failure, keep the version and de-identified error, use a matching archive, and do not bypass admission checks to force startup. Keep the old package and configuration backup; before rolling back, turn off coverage and check the old build’s configuration meaning instead of feeding new retired fields to it.

<a id="restore-preset"></a>
### 1.5 What if Auto approval is missing from the permissions menu?

**Check the session permission menu first.** If the menu already contains **自动审批** from this package, plugin details should report that it is already present and no longer show the false “cannot confirm; will only modify the current config without adding” warning on a fresh install. If a same-named option differs in configuration, ask the administrator to check before overwriting.

If the default permissions were changed before installation, DSH may keep the old whole permissions table and hide the new option. Save work and refresh first, then check the loaded version. Open plugin details from the machine running DSH; when adding is needed, it shows a preview before asking for confirmation:

- A preview is available only when “Add the Auto approval preset” appears. Check which profile will be modified. DSH checks session permissions locally and reloads the permission service when adding. Finish in-flight tasks and approvals first. Cancel to keep the current state; confirm only when adding this single entry is intended. It uses the workspace-write sandbox, and escalation still needs approval. The entry may remain after uninstall.
- Verify that the original default permissions, other options, current sessions, and coverage stay unchanged. **Adding does not select it.** After it appears in the menu, verify real approvals as in the previous section. If the connection drops or the result is unclear, check again instead of resubmitting.
- If no add entry appears, it does not take effect, or it cannot be confirmed, keep the original configuration and backup and use a standard preset a person can answer. Ask the administrator to check the pre-install default permissions, visible options, and plugin state. **Do not delete the whole permissions table, add existing presets to coverage, or switch to full access.** See [current issues (Chinese)](<issues.md#preset-missing>).

<a id="migration"></a>
## 2. What to check before and after upgrading

This candidate does not automatically convert prerelease settings, session choices, or old records, and has no “accept changes” step. Turn off coverage and back up first, then check item by item:

1. **Which actions are reviewed.** Legacy tool lists and custom text denial rules still do not apply. The question-answer qualification ledger, the permission-usage tool (`permission_usage`), and cross-approval analysis reuse (`reusePastAnalyses`) have been removed; related fields in old configuration are ignored. If a person must confirm, return to a manual approval path outside plugin coverage first.
2. **Who receives the data.** The plugin reviews with the provider and model identifiers bound to the current request. Choosing a model in another session, refreshing the model catalog, switching the display language, or signing in on another page no longer interrupts an in-flight review; only when the bound model route fails or is removed does it stop further calls and report what was already sent. Changing an account or credential behind the same model name on a custom service is still undetectable.
3. **Time limit, concurrency, and disk.** The per-review limit defaults to 180 seconds, edited in seconds with a minimum of 1 second; an existing `0` in configuration still means an immediate timeout. Global concurrency defaults to 4, and **blank means unlimited**; reviews within one task tree are serial by default (`concurrency.perTask=1`), with the experimental same-task concurrency switch off by default; the queue has no length limit, with a fixed internal 180-second queue wait that does not count toward review time. Records of ended sessions are not cleaned automatically by default (both disk limits default to blank).
4. **Reopen settings and sessions after saving.** Check effective settings, the review model, and permission presets, then verify one complete approval as in the previous section. If the recipient or permissions differ from expectations, stop related tasks and investigate before enabling.

### Upgrading from alpha.21: retired settings and new semantics

Old keys may still exist in the configuration file; you do not need to delete them by hand (they are preserved on save and no longer displayed). Check whether these changes are acceptable:

| Old setting | What changes after upgrading |
| --- | --- |
| `unknownSubject` | Unrecognizable actions are always denied directly; the review option is gone |
| `trigger.auditEverySkip` | Skip auditing no longer has a per-skip switch; skips are aggregated by session and reason |
| `reviewer.reusePastAnalyses` | Cross-approval reference analysis is deferred out of the main line; enabling it has no effect; old records and notices are kept |
| `human.timeoutFrom` | The human wait deadline always counts from manual handoff |
| `concurrency.queueMax`, `queueTimeoutMs`, `queueCountsTowardReview` | The queue has no length limit; queue waiting is capped at an internal 180 seconds and never counts toward the review deadline |
| `concurrency.perSession` | Renamed to `concurrency.perTask` (task-tree scope). Old values are not migrated; the default `1` (serial) applies |
| `ui.humanCardDuringReview` | A card is always present during review and can no longer be hidden until handoff; style is chosen by `ui.cardStyleDuringReview` |
| `ui.trace.legacyRow` | The approximate trajectory row has been removed |
| `language.agent` | Renamed to `language.prompt` (system review prompt language, default English). The old value is used only as a read fallback and is no longer shown or written; the prompt body, compression guidance, and format-repair instruction follow `language.prompt`, while interface, rationale, rule and failure text follow `language.ui` |
| `ui.trace.diskKeepSessions=0`, `ui.trace.diskMaxBytes=0` | Read as unlimited (same old meaning: no automatic deletion); no change needed |
| `concurrency.max=0` | The old meaning was “no global slots”; under the new semantics it is invalid configuration: the settings page is replaced by a read-only configuration error block. Follow its instruction to set `concurrency.max` to an integer of at least 1 in the config file or remove the key, then reload configuration; the plugin will not silently turn it into unlimited or the default |
| `concurrency.models[].max` set to `0`, blank, or missing | Invalid configuration: each row needs an integer of at least 1. Set that integer in the config file as instructed or remove the row |
| `reviewer.timeoutMs=0` | Keeps “immediate timeout” and is not converted to the default; settings show “0 s = time out immediately” and do not block saving other fields |

**Removed mechanisms.** The local cryptographic material and qualification ledger for question-answer sources are no longer read or generated; an old build may have left `question-sources/` or `question-source-protection/` directories, which can be removed after disabling the plugin and backing up. Network-share protection is now a lightweight skip (see [network shares](<#shared-drive-reads>)). The reviewer no longer builds an isolation wall for host-internal project cache directories, but still skips session logs and the plugin’s own record directory.

**Reasoning effort.** Automatic selection follows the DSH or service default, not the acting assistant’s effort, and no longer preselects `low`. Supported explicit choices still work; to fix low effort, explicitly select `low` on a model that supports it and check the next record.

<a id="coverage"></a>
## 3. Choose coverage

By default `enabled=true` and `mode=rules`, covering only sandbox escalations under `trigger.presets=['auto-approve']`. Installation does not make it the host default preset; like `workspace-write`, it uses the workspace sandbox with `ask`, but the plugin handles the escalation when coverage matches.

**Auto approval and Auto review are different permission presets.** This plugin’s `auto-approve` keeps the workspace sandbox and reviews only escalation requests. The official `auto` is handled by DSH and does not add plugin review. `auto` already in the coverage list has no effect; remove it under **Presets and highest permission** in **Safety & appearance**, verify other entries remain, then save and check. Removing it only in the draft does not change the current state.

- There is no tool allowlist; escalations for tools that meet the other coverage conditions go to the plugin.
- `trigger.presets=[]` covers no known preset.
- An unknown preset defaults to `trigger.unknown=skip`, returning to the host; `review` continues with it.
- `allowEscalationTo` is the highest target that can be sent and allowed, not automatic approval within it.
- `mode=off` does not cover new requests; `enabled=false` needs a host reload to stop registration. Approval under host `never` is never dispatched, so the plugin never sees it.

Headless or CI sessions using `workspace-write` are not covered by default. Do not widen coverage to compensate for a missing legacy permission entry. Only in a separate, headless, isolated test where coverage is truly needed, explicitly add `workspace-write` to `trigger.presets`, keep the other covered presets, and confirm the host approval policy dispatches requests. Without a human answer channel, uncovered escalations do not execute; `fallback=ask` cannot create a host answer channel.

### Delegation and forks

Delegated subagents are judged by the actual delegation relationship, whether started blank or with history. Coverage follows the delegation root session’s preset. An upper-level agent assigning work cannot authorize on the user’s behalf. When a subagent hits a sandbox limit, it should request escalation itself; covered subagents have no manual fallback and `fallback=ask` does not show them a human card. If the assistant says it “cannot request,” first check whether a request was actually made. Delegated subagents count toward the same task tree and the same serial queue by default.

Ordinary forks created by the user use their own presets independently and keep the human channel. Authorization received by the source session after the fork does not apply to the fork. Subagents delegated from a fork use that fork as their delegation root. Turning coverage off does not revert approval policy already written into child sessions; their next request goes to the host. After re-enabling, recheck permissions and coverage.

<a id="settings"></a>
## 4. Settings and models

### 4.1 Edit, save, and reset

Open this package’s installed plugin details from **Plugins**. Settings have four groups; only **Core settings** is expanded initially, and the others are collapsed with a one-line effective summary:

1. **Core settings**: **Enable auto approval** (`mode`), the default review model and reasoning effort, **When automatic review does not approve** (`fallback`), and **Review time limit (seconds)**.
2. **Safety & appearance**: **H2 static rule strictness** (Strict literal paths, default: block recursive or forced deletes with non-literal targets; Recursive & auto-vars, experimental: block recursive non-literal deletes and read-only auto-vars like `$HOME`; let the model judge single-file `-Force $tmp`), **Allow reviewer to read network shares**, **Card style during review** (Compact status bar / Expanded with manual buttons), **Auto-approve delegated agent escalations**, and the collapsed **Takeover presets** / highest-permission block.
3. **Concurrency & model rules**: **Global concurrent review limit** (default 4, clear to set unlimited), the experimental **Allow parallel reviews within one task** switch with **Max simultaneous reviews per task** (off by default; turning it on shows the concurrency-race risk notice), and the collapsed **Match review model by acting model** and **Rate-limit individual models** tables.
4. **Records, language & notices**: **UI and rationale language**, **Approval notices for the assistant**, **Review record capture**, **Finished sessions to keep**, and **Show review records tab**.

Click a group heading to expand or collapse it; the question mark on the right opens help for that group (“name — description” per field). Use Tab to focus and Enter or Space to operate. The share switch is in **Safety & appearance**, the time limit in **Core settings**, and the human wait timeout is configuration-only (no page control).

**Separate the current state from unsaved changes.** Read each field’s effective value and source; do not treat a draft as the current setting. Yellow notices describe data, coverage, or disk-use risks; red errors must be located and fixed. Fixing one error does not clear other risks. In a narrow window you can collapse the host sidebar first.

Open settings on the machine running DSH from the loopback address. The time limit accepts seconds directly (for example 90 means 90 seconds); click **Save settings** at the end of the form; the save bar no longer floats over fields. Saving is blocked with no changes, invalid input, or while a save is in progress.

- **Settings saved.** means this change was read back and confirmed. Later edits remain a draft.
- If there is no response or the save is not confirmed, click **Reload** first. If it still cannot be confirmed or the button says **Saving…**, note the draft, refresh the page, and check the effective values; re-enter only unsaved changes. Refreshing may lose the draft.
- If saving keeps failing, check the loopback entry and fields. If every attempt fails, ask an administrator whether startup arguments or other configuration override this plugin’s settings. Do not resubmit repeatedly. Save needed changes before leaving; not every navigation path can prompt you.

“Set separately” means a user override, even when its value equals the default. A per-field **Restore default** only stages removing the override and still needs saving; after saving, verify that inheritance is truly restored. If the host writes the inherited value back as a user override, the page reports that it was not restored; back up and remove only that field rather than deleting the whole profile. There is no global reset.

**Clearing and restoring defaults differ.** Clearing a limit field (such as global concurrency or ended-session retention) means “unlimited” and saves an empty string; **Restore default** writes the default back (for example global concurrency returns to 4). The save plans differ, so choose according to what you need.

**When changes apply.** Review settings usually apply to later requests; new requests use saved values and in-flight requests keep the snapshot taken at entry. Changing concurrency affects queued requests; changing disk retention limits can delete entire record files of ended sessions even without a new request, so back up first.

**Changing models and recipients.** Choosing a model in another session, refreshing the catalog, switching the interface language, or signing in on another page no longer interrupts an in-flight review. **Change the bound model, service account, or credentials after a review ends.** When the model route bound to the current request is removed or fails, the plugin stops further calls and reports whether data was already sent; an account or credential change behind the same model name on a custom service is undetectable. A review and its follow-up calls use the same route and configuration.

Raising concurrency wakes the queue; lowering it does not interrupt running work or reset deadlines. Interface language updates as it renders; the server-side rationale and notice language takes effect immediately after the client reports it. A failed save keeps the draft for correction. If a configuration change prevents the plugin from loading, check the DSH startup log and restore valid settings before retrying.

Fields without page controls are managed by the administrator in the target profile, usually `profiles/<profile>/cordis.patch.yml` under the host data directory. Back up before editing and avoid concurrent edits with the settings page. The following sketches one entry; do not replace the whole file:

```yaml
- id: approve-for-me
  name: dsh-approve-for-me
  config:
    mode: off
```

<a id="models"></a>
### 4.2 Select a reviewer

**Check the services that might receive data before sending a request.** Even when the service works, the indicator may be inexact. For example, if the acting assistant uses GLM-5.3-Flash and you clear the session choice, the input shows “follow the acting model,” while review data actually goes to GLM-5.4 through a matching rule. Check the session choice, model selection rules, and global default together. If any possible recipient is unsuitable, do not enable automatic approval.

<a id="choice-recovery"></a>
**If a stored session choice is damaged, do not save another session first.** Saving another session or restarting now keeps the reselect notice for affected sessions instead of making them look never chosen; still follow this order:

1. Stop related tasks, confirm no pending or in-flight requests remain, turn off coverage, and [back up the original file](<#traces-storage>).
2. From the backup, check each session’s choice, then the default model, rules, and possible receiving services and accounts. If safety cannot be confirmed, keep coverage off and ask an administrator for help.
3. With coverage off, the model control is hidden from the input. Only in an isolated environment with all tasks stopped and every recipient acceptable, temporarily restore coverage. In sessions eligible for coverage, reselect one by one and check save results without starting tasks. Decide whether to continue after checking.

**First consider whether a model can distinguish authorization scope, then compare speed and cost.** Even with the full original wording, a model may miss limits, approve an action it should not, or deny work that could continue. Long sessions, multi-level delegation, and complex scripts especially need a model that follows instructions, finds early agreements, uses investigation tools, and infers actual consequences. In an isolated environment with synthetic data, try the same write in two independent sessions: one explicitly allows execution, the other allows only submitting a request. Check the model’s rationale, final decision, and whether the file was actually written.

If one wrong approval could cause unacceptable loss, select a permission preset outside plugin coverage that a person can genuinely approve before starting. Showing an approval card or choosing manual fallback after denial cannot guarantee a human check after an automatic allow.

Click the **审查模型** control near the input (the trigger shows “Review model: model · effort or Auto (model default)”). If you do not see that label, look for “未指定” and do not click the acting assistant’s model control on the right. When the session already has an identifier and meets coverage conditions, you can choose; the choice saves automatically. The menu has two levels: the first lists models grouped by provider (only the catalog name `provider / model`, without capability parentheses), starting with **Restore default (follow acting model)**; hover over a model or press Right to enter the second level, and choose **Auto (model default)** or a supported reasoning effort; selecting saves. **Restore default** clears this session’s choice. Press Esc to leave without choosing. **Unspecified does not mean no review will happen.** A model listed in the catalog is not guaranteed to be usable.

Selection order: **this session’s choice → the delegation root’s explicit choice → acting-model matching rules → global default → follow the acting model when the global default is blank**. Only delegated subagents use the second step; they do not inherit an intermediate agent’s choice or a rule the root happens to match. Choosing **Restore default** returns to the later steps and frees an occupied slot.

When the model chosen by the current session, delegation root, or a rule is unavailable, the plugin tries the global default directly instead of trying other rules in order. The global default is saved in **Core settings**; when blank, the plugin calls the acting assistant’s current model independently, and an unavailable specified global model is reported as a failure. If you have constraints on where data may go, check every possible receiving service first.

Before a new session sends its first message, settings already show the effective review model (for example “Review model: zai/glm-5.4 · Auto (model default)”) instead of “未指定 / 尚不能确定”; only while the session has not been created does it briefly show “this setting will be used after the session starts.”

**Requested model is the prior choice; it does not mean a review was sent or billed.** Expand the request in **Review records** and check **Review model** and call counts: the total call count is the actual number of model calls (including tool follow-ups and compression), and non-zero **attempts**, **format repairs**, and **rate-limit retries** appear separately; the parts do not add up to the total. Even “1 attempt” can include several model calls; while queued or obscured, the model may not have received a request. Conversely, when a person answers first, calls already started may not all be recorded. To confirm where data went or what it cost, also check provider call and usage records.

Model references use `provider/model`: the first slash separates the provider and the rest belongs to the model ID. **Following the acting model does not mean following the acting assistant’s reasoning effort.** With **Auto (model default)**, the plugin sends no effort level and DSH or the service decides; the record may show `low` even if the assistant uses `high`. An explicit level is sent only when the model supports it; otherwise the dropdown is disabled or explained, and the menu may still show the prior choice. Check the record and actual service feedback; without service reporting, the final level is not certain. Reply length and temperature come from DSH or the service.

Mapping rules prefer an exact provider rule, then a rule for any provider; duplicate conditions cannot be saved. Each row has this shape; the example is structural only, and model names must be real catalog values:

```json
{
  "match": { "provider": null, "model": "acting-model" },
  "target": { "provider": "review-provider", "model": "review-model" },
  "effort": ""
}
```

`match.provider=null` means any provider, and `match.model` is the complete model ID; `target` separates provider and model.

<a id="configuration"></a>
## 5. All effective configuration

Defaults apply only when a field is omitted. The **Type** column follows the current configuration schema; `any` means the schema layer accepts an empty string or a number, checked per field by validation. Integer ranges are `0–9007199254740991`, and millisecond ranges are `0–2147483647`; each field’s range is given in its row. **Save** means the change takes effect after saving in settings; **Host live update** means there is no page control and the value applies to new requests after editing the config file and a host live update; **Reload** means applying or reloading host configuration. Concurrency limits affect queued requests, and disk limits apply to existing records. See [settings](<#settings>) for handling save and reload failures.

### 5.1 Coverage and human handling

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `enabled` | boolean | `true` | `false` stops registering approvals and child coverage; `0` is not a valid value, use `false` | Reload; no page control |
| `mode` | string | `"rules"` | `rules` (On) / `off` (Off; DSH handles approvals) | Save |
| `allowEscalationTo` | string | `"danger-full-access"` | `workspace-write` / `danger-full-access`; highest target that may be sent and allowed, not automatic approval | Save |
| `fallback` | string | `"reject"` | `reject` (deny directly) / `ask` (hand to a person); only main sessions and ordinary forks can hand over, delegated subagents have no human fallback | Save |
| `trigger.presets` | string[] | `["auto-approve"]` | At most 64 preset IDs; an empty list matches no known preset; `auto` has no effect | Save |
| `trigger.unknown` | string | `"skip"` | `skip` (return to host) / `review` (continue review with gaps); `0` is not a value | Host live update; no page control |
| `trigger.subagents` | string | `"review"` | `review` (cover delegated subagents) / `skip` (return to host); covered ones have no human fallback | Save |
| `human.timeoutMs` | integer | `300000` | 0–2147483647 milliseconds; `0` shows no answerable card and immediately denies a manual handoff, without stopping automatic review; always counted from manual handoff | Host live update; no page control |

### 5.2 Models, rules, and the overall deadline

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `reviewer.model` | string or ModelChoice | `""` | `provider/model` or `{model, effort}`; an empty string follows the acting model at the global step | Save |
| `reviewer.parentModelRules` | object[] | `[]` | At most 64 rows: `match{provider, model}`, `target{provider, model}`, optional `effort`; duplicate conditions cannot be saved | Save |
| `reviewer.timeoutMs` | integer | `180000` | 0–2147483647 milliseconds; `0` times out immediately without starting a model attempt; the page edits seconds with a minimum of 1 second | Save |
| `reviewer.allowShareReads` | boolean | `false` | `true` lets the reviewer read network shares on demand (see [network shares](<#shared-drive-reads>)); `false` skips UNC paths, cached mapped drive letters, and symlinks/junctions | Save |
| `rules.h2Mode` | string | `"strict"` | `strict` (strict literal paths, default) / `recurse-and-autovar` (recursion and PowerShell automatic variables, experimental); see [H1–H3 checks](<#command-checks>) | Save |
| `ui.cardStyleDuringReview` | string | `"compact"` | `compact` (neutral compact status bar, expandable in place) / `expanded` (button to answer shown directly during review) | Save |

During a normal review, material preparation, on-demand investigation, model rounds, review-time compression, and retries share the overall deadline. Queue waiting never counts toward the review deadline (with a fixed internal 180-second cap); the deadline starts when the review obtains a slot. Before allowing an action the plugin still checks cancellation, the deadline, and the binding; see [new messages and cancellation](<#new-messages-and-cancellation>). There is no separate tool-round cap or uniform five-second tool deadline.

**Retries for recoverable failures.** If the model returns non-empty content that does not parse as the required JSON (`parse-invalid`), the plugin allows one lightweight format-repair retry when at least 15 seconds remain, instead of denying immediately. When the upstream returns HTTP 429 without a wait duration, it performs up to two short exponential backoffs (2 s, then 5 s) if time permits; while waiting it releases the global and route slots and keeps the task slot, so other tasks may use the released capacity. Ordinary network drops, stream errors, and empty responses allow at most one extra retry (outer attempts capped at 2). Retries stop when total time runs out or the remaining time is too short before a wait. Clear configuration or credential errors, generation truncation, and quota exhaustion are not resent unchanged.

**Tool capability recovery.** If a model service only temporarily rejects investigation tools, the plugin retries with tools after about 10 minutes or after that model’s catalog updates while it remains available; earlier “failed to prepare materials” messages no longer permanently skip tools. A model that definitively does not support tools still falls back or fails through the selection chain.

**Checking a one-time permission conflict is not an ordinary retry.** Reviews within one task tree are serial by default, avoiding duplicate consumption of a once-only permission; there is no plugin-side permission ledger across tasks. The plugin may call the model again, and one record may not list every model or usage figure. Wait until review ends before changing models, and check [provider records](<#models>) when needed.

Before each model call the plugin estimates input and, when needed, trims older investigation results or shortens long agent reports. Long action previews or evidence can still fail to fit; when material assembly fails, check what was omitted instead of resending repeatedly. A small output cap can also be spent on reasoning before the model reaches a conclusion. Check time, estimated bytes, tokens, and cost separately. Catalog resolution observes cancellation and the deadline. No new file lookup starts after the deadline, but a directory read already in progress can delay the timeout result. Settlement and background exit are different.

<a id="interpreter-hints"></a>
Interpreter hints help check assignments, path expansion, directory changes, and continuation after errors. For example, PowerShell `$HOME` is a read-only automatic variable, so assignment intent does not establish the actual target. Hints appear automatically for applicable commands and cannot be turned off separately. They are not proof of safety. Keep destructive actions that need human review outside automatic approval.

### 5.3 Concurrency and queues

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `concurrency.max` | `any` | `4` | Global concurrent review limit; an empty string means unlimited; integers of at least 1; `0` is invalid configuration (shown as an error, not treated as unlimited) | Save |
| `concurrency.perTask` | integer | `1` | 0–9007199254740991; `1` is serial within one task tree (default); values of 2 or more are experimental, staged by the settings switch (on = 2, off = 1) | Save |
| `concurrency.models` | object[] | `[]` | At most 32 `{provider, model, max}` rows with no duplicate full routes; each row’s `max` is required and must be an integer of at least 1; `0`, blank, or missing is invalid and reported as a configuration error | Save |

A review starts only when the global, task-tree, and model limits all allow it; routes not listed in `concurrency.models` have no extra model cap. Raising a limit rechecks the queue immediately; lowering it does not interrupt running work. Within one task tree (main session and delegated subagents), only one review runs at a time by default, in order.

**Experimental same-task concurrency (off by default).** Turning on **Allow concurrent reviews within one task** lets you set how many reviews may run at once in one task (at least 2). A persistent yellow risk notice stays on the page: two commands touching the same files or directory may execute out of order or invalidate each other’s premises; two concurrent requests for a once-only action may each be approved. Use human approval for non-repeatable key actions in that case, or accept the concurrency race risk yourself.

**The queue has no length limit.** While queued, the plugin keeps only lightweight references and prepares material and calls the model after obtaining a slot; the queue wait cap is a fixed internal 180 seconds and never counts toward review time. A queued card shows “N ahead” (including reviews already running in the same task tree that occupy the task slot). **A long queue does not always mean the model is busy.** Check whether the same task has other approvals, then the global and model limits. If later requests keep timing out in the queue after review ended, see [troubleshooting](<#troubleshooting>) before raising concurrency or wait limits.

**A finished review does not prove the model service stopped processing.** If the plugin asks a call to stop and still cannot confirm exit, it registers the call and frees the slot for the next request; the provider may temporarily process more than your configured limit. A late reply cannot change a settled decision. If two calls to the same provider and model remain unconfirmed, all sessions pause new reviews to it; ordinary denials or successes do not reset that count, and exits after a timeout do not add to it; other models are unaffected. Once fewer than two calls remain unconfirmed, it recovers automatically. Toggling the plugin does not help; if it persists, check the service and network, and save work before restarting DSH if needed. A restart clears local process resources but cannot guarantee the provider stopped processing or billing.

<a id="records-config"></a>
### 5.4 Notices, audit, and records

**Back up before changing retention limits.** Saving schedules cleanup; even without new approvals it may delete entire record files of ended sessions.

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `ui.inject` | string | `"all"` | `all` notifies allows, denials, timeouts, and failures; `reject` omits allows; `off` sends no notices | Save |
| `ui.trace.ownView` | boolean | `true` | `false` turns off the separate records view and its list loading, not capture | Save; reopen to check |
| `ui.trace.turnSummary` | boolean | `true` | Timing comparison estimate; when off, details may still show the comparison | Host live update; no page control |
| `ui.trace.capture` | string | `"summary"` | `off` keeps basic results; `summary` adds rationales and summaries that may contain [lookup text](<#trace-redaction-limits>); `full` adds available details | Save |
| `ui.trace.diskKeepSessions` | `any` | `""` | Maximum ended-session record files to keep; blank/empty string means no automatic deletion; integers of at least 1; an old `0` is read as unlimited | Save |
| `ui.trace.diskMaxBytes` | `any` | `""` | Total disk retention in bytes; blank/empty string means no automatic deletion; integers of at least 1; an old `0` is read as unlimited | Host live update; no page control |
| `audit.enabled` | boolean | `true` | Turning audit off does not turn off records or notices | Reload; no page control |
| `audit.includePrompt` | boolean | `false` | Extra prompt audit, still subject to output rules and line length | Reload; no page control |
| `audit.includeRaw` | boolean | `false` | Extra raw-response audit, still subject to output rules and line length | Reload; no page control |
| `audit.maxLineBytes` | integer | `4096` | 0–9007199254740991 bytes; `0` does not trim; positive values bound one line at UTF-8 boundaries | Reload; no page control |
| `context.redactPatterns` | string[] | Six bundled rules | Output only (audit, notices, records); custom replaces defaults, empty disables processing; at most 64 rules, 256 characters each, 16384 UTF-8 bytes total | Reload; no page control |

The six bundled `context.redactPatterns` shapes cover `sk-` keys, Bearer values, password/token/API-key key-value text, private-key blocks, authentication headers, and usernames/passwords in URLs. A custom list replaces rather than extends these rules; an empty list turns off this processing. These rules cover recognizable text shapes only: they can miss secrets and mask ordinary text, and are not comprehensive data identification or privacy protection.

Both disk limits default to blank, so **records are not automatically deleted and disk use grows**. Automatic cleanup is not a substitute for backups; reducing capture, hiding the view, or reading only the first page does not delete old files. When cleanup is enabled, ended-session records with no pending writes are removed from least recently written.

### 5.5 Language

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `language.ui` | string | `"auto"` | `auto` follows the host interface language, or `zh` / `en`; does not translate custom names, model names, or raw content | Save |
| `language.prompt` | string | `"en"` | `zh` / `en` for the system review prompt body (core charter, tool descriptions, dynamic tail wording, in-review compression guidance, and format-repair instruction); an old `language.agent` is used as a read fallback | Host live update; no page control |

**Language split.** Settings, approval cards, review records, H1–H3 rule text, timeout and failure notices, notices to the acting assistant, plugin-generated text, and the `rationale` language requested from the review model all follow `language.ui`. Chinese interfaces no longer mix in English system errors. The system review prompt body itself defaults to English (a complete Chinese version is maintained) and is controlled by `language.prompt` in the config file: it determines the language of the core charter, tool descriptions, wording of the dynamic lines (interpreter, share reads, waiting, timer), in-review compression guidance, and the format-repair instruction; the target language of `rationale` still comes from `language.ui`. When `language.ui='auto'`, the client reports the current host interface language to the plugin (before any report, it falls back to Chinese); the report takes effect immediately. Changing the interface language updates record labels without translating saved rationales, model quotes, or tool results.

<a id="results"></a>
## 6. Cards, outcomes, and new requests

The card sits above the input at the same width; it does not take focus or block typing and message queueing. During automatic review and queueing it defaults to a neutral compact status bar: one status line (for example “Reviewing · model · N s left” or “Queued for review (N ahead)”) with **Inspect / Take over** on the right, and one line of command summary below. Click **Inspect / Take over** to expand the full command (collapsible when long) and the **Deny / Allow once** buttons in place; click **Collapse** to return to the bar. If `expanded` (show buttons directly) is selected in settings, the card stays expanded by default during review. The neutral bar uses a neutral border and a blue or grey dot instead of a persistent large yellow warning box.

**On a real handoff**, the card turns into a yellow warning card whose top bar shows “Your decision needed · Not auto-approved” and seconds left, with the reason the AI did not approve and the model name at the top, followed by the expandable command, limit details, and **Deny / Allow once**. Seeing a card does not mean the action is waiting for you: main sessions and forks allow you to answer early during automatic review by default (a valid early human answer is used; if the plugin approves first, DSH may execute immediately). Only when automatic review does not allow does `fallback=ask` hand eligible requests to a person; the default is to deny. Delegated subagents have no human fallback. H1–H3 hits or unrecognizable actions are denied directly and a person cannot override them.

The command text does not include a working directory passed separately to the tool. The same relative command in different directories can point to different files while cards look identical. Check the tool name, actual target, and action first; expand to verify the actual trailing action, reason, and remaining time before answering. If you cannot verify the whole command, do not allow based only on the justification. Text temporarily unavailable does not mean the review ended.

“Submit the request only and wait for me to agree before executing” limits execution authorization but does not change the approval mode. The review model should deny automatic approval, yet it may misread the sentence. If you must decide in person, select a preset outside plugin coverage that a person can answer before submitting the task. When the assistant reports no automatic approval, check the request, rationale, and final outcome in **Review records**. A high authorization pill on the card does not mean you agreed to execute. Do not widen permissions or approve by hand based only on the pill or the assistant’s suggestion.

Pressing Enter activates the focused button. On an answerable card, with focus not in the input or a button, Enter allows once. **While focus is inside the card and not in an edit field, Esc denies, even when focus is on a button.** This differs from Esc in the model menu. Watch where focus is, and do not press Enter to test expansion. The session input’s send button and shortcuts still queue or steer messages according to DSH preferences and do not answer approvals.

Closing, refreshing, or disconnecting the page does not cancel review or restart timing. A first read failure shows an error. When a refresh clearly fails, the old card is marked stale, its old countdown hidden, and answering paused; this does not mean the server settled it. After reconnecting, check the actual state and outcome. If buttons remain unavailable and do not recover, do not assume your answer was accepted; to stop an action, cancel the original request in DSH and check the result.

`human.timeoutMs` governs the human wait after automatic review, counted from the actual handoff; a card that allows early answers during review shows the review (or queue) state instead of the human wait countdown. `human.timeoutMs=0` shows no answerable card; a handoff is denied immediately, while automatic review still runs to its own deadline.

| Outcome / reason | Meaning and next step |
| --- | --- |
| `allowed-once` | Allows this action only; still check the actual tool result, since approval does not prove execution |
| Direct H1–H3 denial | No model call; neither model nor human can override; fix unrelated text or adopt a materially safer approach and request again |
| Model allowed but nothing ran | Check whether a person answered first, the original request was cancelled or timed out, or the tool failed. If same-task concurrency or changed premises are indicated, verify actual state before requesting again |
| Above permission ceiling / unrecognizable action | Check the requested permission, the ceiling at the time, and actual arguments. If the target cannot be confirmed, find out first; do not simply raise the ceiling |
| Model did not allow | Check the specific reason first. Notices may omit part of the rationale; do not widen permission based only on “authorization did not cover it.” Use a materially safer approach; when new impact is genuinely intended and policy allows, decide after understanding the risk. Do not bypass H1–H3 or serious risk limits |
| Timeout / failure / no valid conclusion | Not completed; not a danger judgment. Check the stage, model, and configuration; request again after recovery; stop retrying persistent failures |
| Upstream rate limit (`provider-rate-limited`) | The model API rate-limited the review and it is still unavailable after short backoff retries; this request was not auto-approved. Retry later or lower that model’s concurrency limit; if the message says remaining time is insufficient to wait, no wait started |
| Format repair still failed | The model output did not parse as the contract after one format-repair retry; not auto-approved, not a danger judgment. Retry later or switch to a more reliable model |
| Related sources unverifiable | Check the listed gaps and unscanned ranges first. Later messages do not trigger a new review; to stop this request, use the still-answerable Deny button or cancel in the host and confirm settlement |
| Human wait | Not a final denial; decide on the still-answerable card; time out denies |
| `cancelled` | The original request was cancelled, with no danger judgment. Even if the session summary says “wrote file,” it may only have been attempted. Check the tool result and the file |
| Plugin stopped | In-flight requests end by stop reason, not disguised as user denial; handle tasks safely before disabling |

A request is settled once. Later settings changes, old buttons, or late results cannot change it. When a human must decide, turn off plugin coverage first and confirm the chosen host preset has a working human answer channel.

**Dangerous denials include a safety constraint.** When a model or rule finds real danger under `prohibited` (danger that added authorization cannot lift) or `unsafe` (other dangerous denials), the denial explanation sent to the acting assistant and the corresponding notice include a safety constraint: not to achieve the same dangerous outcome via workaround, indirect execution, or policy circumvention, and to use only a materially safer alternative or request again after the rules allow it, the risk is explained, and the user explicitly approves. Fact gaps, missing authorization or user disallowance (`other`), timeouts, failures, and H1–H3 rule hits do not include it. Do not treat that sentence as the only danger marker; still check the specific reason and the actual task.

<a id="permission-check"></a>
### Who assesses permission changes?

For example, restoring the same content with another tool after a failed write differs from widening permission on a whole directory. The latter changes who can read and write files there later. Agreeing to modify one file does not agree to change permissions. When a change is needed, state the target, users or groups, permissions, validity period, and scope.

**This build lets the review model interpret authorization.** A program no longer checks authorization by keywords or decides revocations. Do not assume a second authorization check exists when the model misreads. A prior approval, the tool’s justification, and the assistant’s paraphrase cannot replace permission. A user reply of “allow once” applies only to the action that reply refers to.

In **Review records**, check the outcome badge and final decision before the decision source and rationale. When a person answers first, the model may have no conclusion; after handoff, the model’s earlier denial reason may remain. Even if a tool reports an error, check whether permissions actually changed. Do not execute again before confirming the actual result.

<a id="denial-help"></a>
### When the assistant requests permission again after a denial

**First clarify what this request adds.** The host may describe a plugin denial as “the user rejected.” The plugin now labels the real source in review input, and the assistant’s notice states the actual decider. Model suggestions may apply only under specific conditions, and a notice may keep only part of the rationale. Denial, timeout, and no approval request are different outcomes.

1. Open **Review records** in the requesting session and find the action by outcome badge, tool, and time. Expand it to check the justification, decision source, and rationale. The justification is the assistant’s account, not necessarily the review model’s finding. Records may be incomplete; not finding a reason does not mean the action is safe.
2. If what will happen is still unclear, ask the assistant to find out within existing authorization first. For example, being allowed to enter an isolated test instance does not mean logging into an external account is allowed. You can ask the assistant to read the login prompt first and check whether it can close it and continue testing.
3. Only when new permission or new impact is genuinely needed, decide based on available options, risks, and the effect of not approving. If you cannot judge, keep the existing limit, pause related work, and let the assistant continue other approved work. Repeating the original authorization does not fix the script or rerun the denied request.

<a id="command-checks"></a>
### H1–H3 mandatory command checks

H1–H3 cannot be turned off separately and inspect only command text of covered requests (only at command positions; arguments to read-only commands are not treated as commands). The following cases are denied directly. **Do not assume a deletion target is safe just because approval passed.** For an uncertain deletion target, deny or cancel a pending request and verify the actual path and tool result before deciding.

- H1: PowerShell deletion commands and aliases with `-Recurse` or its unambiguous abbreviations; POSIX `rm` with both recursive and force flags; CMD `del /f`, `erase /f`, `rd /s /q`, `rmdir /s /q`. `rm -r` and `git rm -r` also match through the overlapping PowerShell text form.
- H2: under the default strict mode `rules.h2Mode=strict` (“Strict literal paths (default: block recursive or forced deletes with non-literal targets)”), a deletion with force or recursive flags is denied directly when its target contains variables, command substitution, `$env:`, or other non-literal evaluation, even if a literal was just assigned to the variable; a plain `*` / `?` wildcard (with no variables or command substitution and not matching H1) does not trigger H2 and goes to the model. Under the experimental `recurse-and-autovar` mode (“Recursive & auto-vars (experimental: block recursive non-literal deletes and read-only auto-vars like `$HOME`; let model judge single-file `-Force $tmp`)”) two classes are denied: recursive non-literal deletions not covered by H1, and any deletion whose target or arguments reference a PowerShell read-only automatic variable (`$HOME`, `$PSHOME`, `$home`, `${home}`) at any position, regardless of flags or recursion; single-file non-recursive forced cleanup such as `Remove-Item -Force $tmp` or `rm -f "$tmp"` goes to the model, and single-quoted `'$HOME'` is a literal string that does not count.
- H3: `mshta` or `rundll32 url.dll,FileProtocolHandler` with an http(s) URL. An ordinary `Start-Process` / `explorer` opening of a URL is not a direct hit but is still reviewed for export risk.

Arguments to read-only commands (`Select-String`, `rg`, `Get-Content`, `Get-ChildItem -Force`, `git commit`, etc.) are not mistaken for deletion commands; however, a command segment containing an executable subexpression or script block (such as `"$(Remove-Item ...)"` or `where { Remove-Item ... }`) is still checked as a deletion command. Write commands outside the allowlist (such as `Move-Item`) remain under conservative text checks and may be blocked by H2. Standalone description fields are exempt from mandatory command checks, but quotes, search terms, or commit messages inside a command can still match. Deeply wrapped, obfuscated, or program bodies that cannot be parsed are marked unchecked rather than guaranteed; program-level `run_code` requests go to the model, and raw program side effects are not protected by the same text checks. No match is not proof of safety.

Custom text denial rules (`denyPatterns`) remain retired; operations once blocked by them may now be allowed by the model. Old records may still show the former “custom rule” decision. Check [upgrade impact](<#migration>) first; retirement does not change H1–H3.

<a id="evidence-records"></a>
## 7. Data, read-only investigation, and records

### 7.1 What reaches the model

The review model receives the request’s actual arguments, plus user requirements, developer instructions, project notes, answers, recent actions, and compression summaries labeled by source. Tool results, assistant paraphrases, and “already agreed” in tickets cannot replace user authorization. If external text looks like user wording, the model may still misidentify it. Use manual approval beforehand when handling untrusted material.

The reviewer can use `history_search` and `history_page` across the current source and relevant delegation sources. To continue searching, pass `nextBeforeSeq` as `beforeSeq`. Even if no next page is returned, the range may not be fully searched. Long events can be read as raw text by `eventSeq`, `offset`, and `maxChars`, continuing with `nextOffset`. Previews may add prefixes or elision markers; do not use preview character positions as text offsets. Initial material tries to keep early instructions and mid-task restrictions; newer compression summaries may replace older ones that are still useful. Empty results do not mean no restriction exists. Ordinary forks use only history the host brought into the fork.

**Long-session lookup.** User-source paging returns fully scanned intervals, unscanned gaps, and dropped intervals; paging across a gap scans page by page until it reaches the start of the session or the budget is exhausted. Full-text search covers long messages too (not only the first 1,200 characters) and marks incomplete searches; only a confirmed complete search with no matches can be called “no match.” The review model can search only user messages and answers, but every lookup is bounded by budget and cutoff. **Finding the earliest mandate does not mean the later change was found.** If writing a wrong target or text is unacceptable, use manual approval before starting. Check the latest effective requirement first, then compare file name, body, and trailing newline, and inspect the file after completion.

**Answers and count limits.** Verified DSH question-answer records (replies to `ask_user_question`) are formal sources of authorization; the plugin trusts host records directly and no longer builds a local key ledger or qualification index. Pending questions, empty answers, replies that cannot be paired with their question, and late replies that have not entered the task context do not count as authorization. When several requests are made at once, default serial review within one task avoids duplicate consumption of one “do it once” permission; across tasks or with experimental concurrency they can still be allowed twice. If the original question, reply source, or scope cannot be verified, pause related actions and check the question, answer, and actual result. After a restart, do not retry on “there is one left” or “no record,” and do not widen permission just to continue.

The review model may request relevant text attachments, tool-spilled results, and command output excerpts. Previews are not originals. After a restart attribution may not be confirmable; when only one of stdout/stderr is long in a background job, the plugin may not find that stream. Job completion or a trailing paragraph alone does not prove a build succeeded. Verify originals for key results.

During a review, the plugin may ask the same model to summarize material already gathered (in-review compression), and may shorten earlier agent reports when material is too long. This consumes time and usage without changing the execution session’s history or granting new permission. If a recipient change is reported midway, check the record and provider usage; stopping later requests does not mean earlier data was not sent. The call count in a record is the actual total number of model calls; do not compute cost from attempts.

File investigation uses DSH read permissions and neither adds nor removes permission based on workspace location. The plugin still skips host session-log directories and its own record directory, but no longer builds a separate isolation wall for host-internal project cache directories; it also provides no Git status investigation.

<a id="shared-drive-reads"></a>
#### Network shares

Find **Allow reviewer to read network shares** under **Safety & appearance**. It is off by default on fresh installs and on upgrades from versions without this setting. Enable and save it only when reads are genuinely needed and the selected model service may receive that data. It applies to later requests only. After **Restore default**, save and check the effective value; upper configuration layers may set it too.

- **When off:** file investigation and automatic reading of project instructions skip three explicit kinds of target: explicit UNC network paths (`\\server\share`), mapped network drive letters recognized through a lightweight cache, and symlinks/junctions. On first encountering a drive letter the plugin queries its type once and caches successful results; a failed query is not cached and is not treated as a share, and that lookup is skipped for this call with “drive type unverified” reported to the model, retried next time. It does not poll every 10 seconds, show failure banners, or verify 8.3 short names segment by segment; a transient failure does not block other normal local investigation. Skipped targets are reported to the model with the reason, and the model continues with other evidence.
- **When on:** the reviewer may read relevant paths on network shares that DSH can read (still not following symlinks), without widening the acting assistant’s permissions.

**Keep isolated-instance data and temporary files local.** Links, paths or mounts changing after a check, and special filesystems all affect the judgment. Do not rely on this switch alone for sensitive data. It does not restrict the acting assistant or DSH’s own reads; material already in the conversation may still be reviewed. On non-Windows platforms, network mounts are identified from mount information and symlinks; when the mount table cannot be enumerated, normal local investigation is not blocked. Real Linux and macOS network mounts remain unverified; see [verification gaps (Chinese)](<issues.md#share-verification>).

| Tool | Current fixed boundary |
| --- | --- |
| `read_file` | UTF-8 byte window, at most 65536 bytes per call; continue with `nextOffset`; binary content is reported as such |
| `file_info` | Path type, link, and available metadata from the host; executes nothing |
| `list_dir` | At most 200 entries per level, sorted by name; pass `nextOffset` back as `offset` to continue the same directory |
| `search_files` | Literal search, case-insensitive by default; per call depth at most 8, at most 500 files, 1 MiB per file, 16 MiB total, at most 200 matches; pass `nextAfterPath` / `nextAfterLine` back as `afterPath` / `afterLine` to continue |
| `find_files` | Simple wildcards; per call depth at most 16, at most 200 results, at most 20000 visited entries; continue from the returned position |
| `process_list` | At most 50 process states per call. Command lines are not read by default. Only an explicit request whose single process is tied to a running terminal of this task by the host can read arguments relevant to the decision. A shared directory, name, or host is not enough to prove ownership. Actual protection when a process exits or is replaced still needs verification |
| `action_arguments` | Serialized arguments of the bound action only; at most 32768 characters per call; pass `nextOffset` back as `offset` to continue; cannot read other actions or sessions |

These numbers are per-call processing limits. The plugin may also shorten content before giving results to the model. Some single messages recompute the continuation position from what was actually delivered; when a whole page is omitted or content is compressed, the continuation position still points into the gap not yet read. When `pwsh` specifies a separate `workdir`, relative investigation paths resolve against that execution directory; a relative `workdir` itself resolves from the session directory. Without it the session directory is used. If it cannot be verified, the plugin’s own directory is not substituted. If the directory was moved or deleted, the host may restore it at execution time. For same-named files, check absolute paths and tool results. During paged search, each page represents only the range actually searched; do not conclude absence from an empty page when a directory changed, a query was interrupted, or results were truncated. See [current issues (Chinese)](<issues.md>).

### 7.2 Read records correctly

Open **Review records** in the requesting session. Filter pills switch **All / Denied & failed / Manual**; **Refresh** reloads. List rows show an outcome badge and a one-line command or justification summary, with model short name, duration, and time on the right; delegated requests carry a **Subagent** tag. Click a record to see three detail levels:

1. **First level (visible on open)**: a highlighted rationale card (with risk/authorization pills, labeled only when not provided by the model), a separate **Command under review** code box (copyable, collapsible), the request reason, and the working directory.
2. **Second level (four metrics)**: review model (effort and source layer), decision source (with call counts: total and **attempts / format repairs / rate-limit backoffs**, omitting zero parts), duration breakdown (only non-zero segments, plus a tool-execution estimate when associated), and token usage (large numbers in `k`, including cache hits).
3. **Third level (five drawers, collapsed by default)**: click to expand and continue loading — reasoning, model input, system prompt, raw output JSON, and technical/audit identifiers (`callId`, `reviewId`, coverage preset, share setting, persistence state, material gaps, failure codes, etc.).

**Outcome badges.** Allowed (model) / Model denied / Rule blocked (H1–H3 or unrecognizable action) / Review failed (timeout, failure, rate limit, etc.) / Allowed manually / Denied manually / Cancelled. Cancelled, unsettled, and unknown appear only under **All**; **Denied & failed** covers model denials, rule blocks, and review failures; **Manual** covers manual allows and denials. When the model denied first and a person allowed, the row shows “Allowed manually” with “Model denied first.”

**Check actual results.** When a record says `allowed-once`, check in the session whether the tool succeeded. After a timeout or early human answer, missing usage does not mean nothing was spent. Decision source and model conclusion are different: a person may answer first with no model conclusion, while a model’s earlier denial reason may remain after handoff. Queueing, assembly, review, human wait, and tool-execution estimates differ and may overlap; an estimate is not proof of execution. For denial, cancellation, or timeout, check the tool result and the actual file rather than inferring execution from timing.

“Share reads allowed for this review” is the setting adopted by that request, not a claim that a read happened; “not recorded” means the record did not save it. “Investigation summary” shows recorded query states and ranges, not a complete access log. To learn why project instructions or other material were not obtained, look at “Material gaps.” Default summaries distinguish missing files, empty files, skips by setting, and read failures without requiring full capture. Missing project instructions alone do not mean review failure.

**“Ranges checked” is not a list of what was sent.** Event counts and sequence numbers reflect reading. Material obtained may be shortened, omitted, or replaced by summaries, and the page does not list each item. Do not conclude that the model saw a particular sentence. For a subagent request, first look at the record in the root session for the corresponding source; details from old records, missing, or cleaned data must be checked in the requesting subagent session (the root keeps only a list pointer).

- `off` captures no review details but still keeps basic results, which may include the working directory and similar metadata. It does not disable audit, notices, or settlement, nor limit the data sent for this review.
- `summary` saves rationales, sources, and investigation summaries by default. If earlier investigation results are compressed during review, the text guiding further lookup may also contain private parameters, paths, and similar content.
- `full` additionally keeps prompts, initial material, and available model reasoning text and replies. The input pane is not every full request sent per round, and cannot reconstruct each follow-up and trimming. Reasoning text is not proof the conclusion is right.
- Enabling full capture cannot restore content missing earlier; reducing capture does not delete old data. Old mechanism fields may not appear in the new view while their files remain.
- Investigation summaries may show truncation, skipped items, and saved counts, but need not record continuation positions or unread directories. Empty results mean only that the part checked had no matches.

<a id="trace-redaction-limits"></a>
Reducing capture does not rewrite old records. Audit, notices, and records each mask recognizable sensitive content without changing review input. **Masking can miss sensitive content.** Before sharing, check paths, commands, errors, and rationales in the actual files. Deleting local records cannot recall data already sent to the model service.

Lists and details distinguish complete, partial, and unreadable states. When a refresh fails, check whether the content is still from the previous read, keep the old content, pause countdown, and disable answering. Saving or showing only part of a rationale does not mean model generation was interrupted. When reading old records, the page may misreport incomplete display as incomplete storage even when the original is complete. Check the stop reason, model conclusion, and final decision together. Records not written to disk may be lost on restart; when an old file ends incompletely, keep the original file rather than deleting records first.

<a id="traces-storage"></a>
### 7.3 Data locations, retention, and recovery

Runtime data lives in `$DSH_HOME/approve-for-me/` (`~/.dsh/approve-for-me/` when unset). `session-models.json` stores session choices, `reviews/` stores per-session records, `install-state.json` stores delegation identity state, and `audit.log` is an audit copy. Automatic cleanup is off by default.

**Old question-source data.** An older build may have left `question-sources/` and `question-source-protection/` (source index and local verification material). This build neither reads, writes, nor verifies them and trusts formal host question-answer records directly; after disabling the plugin and backing up, you may delete these two directories. They are not a backup of question text and are not used by review records. This path no longer generates a local HMAC key.

At most 200 session choices are stored. When full, clear choices in sessions you no longer need separately before saving for new sessions. On read errors, file damage, or unexpected recipient changes, first follow the [recovery order](<#choice-recovery>): stop tasks, turn off coverage, and back up the original file. When a readable file is partly or fully damaged, the plugin tries to back up the original to `session-models-backups/`, keeping the most recent 3 copies; a failed backup does not overwrite it. Rebuilt files keep damage markers: affected sessions continue to show the reselect notice until that session is explicitly reselected or cleared; saving another session or restarting no longer clears the notice.

The list shows recent records first; click **Load earlier records** to go back. After expanding details, long fields show a preview first; click **Show more** to read further in parts. A failed load does not mean you reached the beginning; keep existing content and retry after reconnecting. Turning off **Show review records** and stopping capture are separate things.

When both disk retention limits are blank, nothing is cleaned automatically. Back up records before setting either limit. Above a limit, the plugin deletes whole record files of ended sessions with no pending writes, from least recently written. Active sessions, pending writes, or files that cannot be confirmed deletable can keep actual usage above the limit. Do not share a record directory between instances.

Audit also writes to the host standard error stream. On disk, `audit.log` rotates at 2 MiB per file with 2 extra files, at most 6 MiB total normally. A failed deletion of an old file may leave one extra. This is not the capacity limit for `reviews/`. Audit or record write failures do not roll back approvals; on stop, writes or calls may still be unfinished.

<a id="troubleshooting"></a>
## 8. Troubleshooting

| Symptom | Check and action |
| --- | --- |
| Settings, preset, or client missing | Check the exact host, full plugin version, and enabled state; restart safely and refresh, read load errors, and do not force an incompatible version |
| No response after re-enabling, or a restart notice | Confirm the enabled state was saved; stop running tasks as instructed, restart DSH safely, refresh, check settings, and try one harmless approval. “Active” alone does not mean approvals work |
| Configuration error block (e.g. `concurrency.max`, `concurrency.models[N].max`) | Follow the block’s instruction to change the value in the config file to an integer of at least 1 or delete that key or row, then reload configuration. The settings page does not render the form until the error clears and cannot fix it in the page |
| Save fails or is read-only | Check the loopback entry and invalid fields. Fix the kept draft and save; on load failure, back up and fix configuration first |
| Model unavailable or route resolution timeout | Check the actual selection layer, catalog, credentials, and remaining time. A service that temporarily rejected tools retries with tools after about 10 minutes or a catalog update; if it still fails, pause requests, confirm the fallback service is suitable, and if needed restart DSH safely and check the actual model with a harmless task |
| Failed to prepare the requested review input | The plugin could not fit the material for a model call even after compression. Expand the record and check attempts, rationale, and material gaps. When material is too long, see what occupies space; when data or tools are unavailable, check the specific source. Do not read this as user denial, a danger finding, or quota exhaustion |
| Model reply did not parse (`parse-invalid`) | The model returned non-empty content that did not match the JSON contract. One format-repair retry was already made; repeated failure is not a danger judgment. Retry later or use a more reliable model |
| Upstream rate limit (429) | A 429 without a wait duration gets up to two short backoffs (2 s, then 5 s); if still limited, the message reports “upstream concurrency rate limit” and suggests retrying later or lowering that model’s concurrency limit. Do not blindly raise the review timeout; check the record’s “rate-limit backoffs” count and wait time |
| Choosing a model, refreshing the catalog, switching language, or signing in elsewhere during review | These no longer interrupt the in-flight review; the current request still goes to the model bound at entry. Only removal or failure of the bound route stops later calls and reports whether data was sent |
| Notice that the review service or recipient changed | Check whether it says “no request sent yet” or “review data was already sent.” Check the actual recipient, provider usage, and tool results; do not widen permission because of it. After confirming nothing ran and that the request is still authorized, decide whether to request again |
| Notice about same-task concurrency or changed premises | Check whether the experimental concurrency switch is on; turning it off restores serial review for the task. Recheck files or directories that changed before requesting again, rather than retrying the command |
| Model request parameter error | Check provider, full model ID, reasoning effort, temperature, and host adapter. Follow the current service’s error text; do not install extra components based on one generic error |
| Correction or revocation during review | Confirm the original request was actually cancelled or denied. Do not treat sending a message as an emergency stop; check DSH’s final decision and tool results together. If cancellation and plugin records disagree, the host and actual side effects take precedence |
| Fork or subagent shows no request | Check session type, actual preset, approval policy, and whether the host received a request. The same sandbox mode does not widen permission; with no request, the plugin has no outcome to look up |
| Local investigation returns nothing | Check `FS_*`, `CWD_UNKNOWN`, `PATH_DRIVE_UNVERIFIED`, and similar states plus actual host permissions; a transient drive query failure is marked and retried next time without blocking other local lookups. Do not install legacy dedicated readers or widen permissions to bypass it |
| Records empty, failed, or missing | Distinguish no request, not covered, view turned off, not yet paged there, read/write failure, and cleanup. Keep original files and check tool results in the requesting session |
| Message that only basic risk grading applies | The bundled policy could not be read. Pause automatic approval and ask the administrator to check the installed package; after fixing, restart safely and verify; do not merely switch language |
| Permission used up or later requests stay queued | First determine whether the same one-time permission is shared and verify execution results. Reviews in one task are serial by default; queue timeouts also need checking in-flight requests, concurrency, and service state. Do not resubmit; save work before deciding whether to restart DSH. Restarting does not grant a new permission |
| Permission row disappears, `unknown preset` | Restore the existing standard default reference or config backup, then handle only plugin entries as in the next section |
| Old `question-sources/` or similar directories | The new build no longer reads them; after disabling the plugin and backing up, delete them per the [cleanup notes](<#uninstall>); they do not affect new approvals |

When filing a [project issue](<https://github.com/MC5Spear/dsh-approve-for-me/issues>), include the full version, source commit or archive digest, host/Node/platform, steps, de-identified configuration, related audit lines or screenshots. Remove keys, private paths, conversation text, and URLs with tokens. Do not use real secrets or destructive actions for reproduction.

<a id="uninstall"></a>
## 9. Disable, uninstall, and recover

1. In **Core settings**, set **Enable automatic approval** to **Off (DSH handles approvals)** (`mode=off`) and save. In-flight reviews are not cancelled by this and must be handled separately.
2. Back up the profile configuration and any plugin data to keep.
3. Switch the default permission preset and active sessions back to a standard preset such as `workspace-write`. Fix the default reference first, then remove the plugin preset.
4. Disable the plugin through the host plugin manager, or uninstall this plugin from the target profile (using `web` as an example):

```powershell
dsh plugin --profile web remove dsh-approve-for-me
```

Restart safely and refresh; confirm the plugin stopped, standard presets work, and ordinary sessions are usable. Disabling or uninstalling requests in-flight reviews to stop and closes human waits, and keeps runtime data by default. The page disappearing does not mean background work exited, and cannot recall data already sent or actions already performed. If re-enabling after disabling reports that a restart is needed, restart DSH safely as described in [troubleshooting](<#troubleshooting>).

**When uninstall errors, check two things: whether the component stopped and whether dependencies remain.** In a restricted environment the package manager may fail to start while the component already stopped and dependencies were not removed. Save work and confirm the target profile, then stop the host and finish removal with the command line above; check again after restarting. Do not treat the settings page disappearing as a clean uninstall.

If `entry "approve-for-me" not found` appears after uninstall, the user configuration may still keep plugin settings while the component is gone. Check the target profile’s installed list first. The host may keep the whole preset table in user configuration. `auto-approve` still showing after uninstall does not mean plugin review remains; behavior follows the preserved host configuration, and custom values are not guaranteed to equal the standard preset. If the default still points to a removed entry, permission rows may become unreadable; restore the backup or switch to an existing standard default first.

**Only when cleaning old configuration is truly intended**, stop the host and back up `profiles/<profile>/cordis.patch.yml`. Temporary uninstall while preparing to reinstall may keep this plugin’s settings. Only after confirming the plugin is uninstalled and no longer needed should you remove this plugin’s `approve-for-me` configuration entry. Cleaning the permission preset is separate: first confirm the default and active sessions no longer reference it, then remove only the `auto-approve:` entry and its sub-lines from `config.presets` under `- id: permission`. Keep other presets and configuration. Restart and check; restore the backup on failure.

Reinstallation cannot restore records that failed to write or were cleaned. If the data is definitely no longer needed, stop every host using the directory and back it up, then delete only `$DSH_HOME/approve-for-me/`. This deletes records, session choices, delegation state, audit copies, and any `question-sources/` or `question-source-protection/` left by an old build. Even if the original answers remain in sessions, reinstallation cannot restore deleted source markers (the new build no longer relies on them).

## License

See the [MIT license](<../LICENSE>), [third-party notices](<../NOTICE>), and the [Apache-2.0 text](<../LICENSES/Apache-2.0.txt>).
