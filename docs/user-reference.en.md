# User reference

[中文](<user-reference.md>) · [English home](<../README.en.md>)

This reference covers **`0.3.0-alpha.24+dsh.0.3.0-rc`** (alpha prerelease), sharing one package across DSH `0.3.0-rc.1` through `0.3.0-rc.5`. See the [changelog](<../CHANGELOG.en.md>) for version changes and [current issues (Chinese)](<issues.md>) for known limits.

| Task | Entry |
| --- | --- |
| Online install, tag updates, and local packaging | [Install and update](<#installation>) |
| Upgrading and retired settings | [Upgrade changes](<#migration>) |
| Coverage, subagents, and forks | [Coverage](<#coverage>) |
| Settings, review model selection, and recovery | [Settings](<#settings>) · [Models](<#models>) |
| All 27 configuration defaults and ranges | [All effective configuration](<#configuration>) |
| Approval cards, outcomes, and command rules | [Cards, outcomes, and rules](<#results>) |
| Review input, read-only tools, records, and storage | [Data and records](<#evidence-records>) |
| Troubleshooting, disabling, and uninstalling | [Troubleshooting](<#troubleshooting>) · [Disable & uninstall](<#uninstall>) |

<a id="known-issues"></a>
## Before use

The plugin reviews local sandbox escalations that reach DSH approval within its coverage; full-access actions that never trigger approval do not pass through the plugin. Remote execution approval is not supported—turn off plugin coverage before using remote execution.

- **Data sent for review:** Commands, relevant conversation, and needed file contents are sent directly to the selected review model service (which may include readable files outside the workspace or private project content). Confirm that service is suitable for your data before enabling.
- **Execution boundary:** Once approved, DSH executes immediately. Models can still make mistakes and built-in rules cannot cover every risk. For critical deletions, [permission changes](<#permission-check>), or non-repeatable actions, choose a manual permission level such as `workspace-write` in the permission menu below the input beforehand.
- **First run:** Try one harmless escalation outside the workspace in a test folder first to verify the review model and records. See [current issues (Chinese)](<issues.md>) for other limits and unverified platforms.

### New messages and cancellation

A review evaluates context that entered the session before DSH received the escalation request; queued messages apply only to later requests (current file and process state can still be inspected during review).

**Sending a message is not an emergency stop.** To stop a pending approval, click **Reject** on the card or cancel the request in DSH; refreshing, closing the tab, or disconnecting does not cancel server-side review. Stop related tasks first when changing plans or revoking permission mid-session.

<a id="installation"></a>
## 1. Install, update, and verify

### 1.1 Version and environment

| Item | Requirement |
| --- | --- |
| Plugin | `0.3.0-alpha.24+dsh.0.3.0-rc` (prerelease tag `v0.3.0-alpha.24`) |
| Host | DSH `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, or `0.3.0-rc.5` |
| Node.js | `^24.22.3 || >=26.13.1` (check with `node --version`) |
| Tools | pnpm available to DSH; local source packaging also needs npm |

`+dsh.0.3.0-rc` marks the compatibility line and does not affect SemVer ordering. The plugin reuses host interface packages directly; do not install separate copies.

### 1.2 Online install and updates (recommended)

Updating and restarting interrupt active tasks; wait for running tasks to finish and back up important settings or records first (see [upgrade changes](<#migration>)). Do not install this line from the retired `0.2.1` branch.

- **First install (GitHub prerelease tag, recommended):**
  - **Interface:** Open **Plugins** → **Add plugin**, paste the address below into **Package name or address**, click **Install**, then **Enable now**:

    ```text
    github:MC5Spear/dsh-approve-for-me#v0.3.0-alpha.24
    ```

  - **CLI** (using the `web` profile as an example; substitute another profile name if needed):

    ```powershell
    dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#v0.3.0-alpha.24
    ```

  You can also install the branch address `github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.3.0-alpha` on a first install.

- **Updating to newer alpha builds:**
  - DSH checks the address string rather than the inner package version, so **re-entering `#adapt/dsh-0.3.0-alpha` reports the plugin as already installed**.
  - **Recommended update (in-place, keeps settings and records):** Replace the ref after `#` with the new prerelease tag (such as `#v0.3.0-alpha.24`) or a new commit hash from `adapt/dsh-0.3.0-alpha` (`github:MC5Spear/dsh-approve-for-me#<commit-hash>`) in the GUI or CLI.
  - **Alternative:** [Uninstall](<#uninstall>) the old copy (settings and data stay intact), restart DSH, and add the branch address again.

<a id="install-script-approval"></a>
### 1.3 Local `.tgz` archive and source install (alternative)

With a local `.tgz` archive, paste its absolute path in the UI or run:

```powershell
dsh plugin --profile web add --ignore-scripts --save-exact "<absolute path to the archive>"
```

Pack and install from a clean source root (no build step required):

```powershell
$package = (npm pack --ignore-scripts --json | ConvertFrom-Json)[0]
if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
dsh plugin --profile web add --ignore-scripts --save-exact (Join-Path $PWD.Path $package.filename)
```

Or install direct dependencies in a dedicated source copy and add the directory (`--legacy-peer-deps` avoids duplicating host peer packages):

```powershell
npm ci --omit=dev --legacy-peer-deps --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
dsh plugin --profile web add $PWD.Path
```

The plugin has no install scripts and does not require native modules like `koffi`. On write errors, check permissions for the account running DSH. Keep the `.tgz` file in place after installing by path.

### 1.4 Restart and first checks

1. Restart DSH safely as prompted and reload the page.
2. Open **Plugins → Installed → this package** and confirm the full version and four settings groups: **Core settings**, **Safety & appearance**, **Concurrency & model rules**, and **Records, language & notices**.
3. Open a new session and confirm **Auto approval** (`auto-approve` / 「自动审批」) appears in the permission menu below the message input (alongside read-only, workspace-write, and full access—not a top-bar chat mode, and distinct from the official experimental `auto` preset).
4. Note that the DSH plugin details page has two independent switches—the top package switch and the **Included components** switch below. If re-enabling does not take effect, make sure the lower component switch is on; if DSH cold-started while disabled before you re-enabled it, restart DSH safely as prompted on the page.
5. If `mode=off` was saved earlier, set **Enable auto approval** back to **On** under **Core settings** and save. Select the `auto-approve` permission level, try one harmless escalation outside the workspace, and verify the record and file result.

<a id="restore-preset"></a>
### 1.5 What if Auto approval is missing from the permissions menu?

If default permissions were customized before installation, DSH may keep an older full permissions table that hides the plugin’s `auto-approve` permission level:

1. Save work, refresh, and confirm the plugin loaded cleanly.
2. Open plugin details on the machine running DSH; if “Add the Auto approval preset” appears at the top, click to preview and verify the target profile name.
3. Wait for active tasks to finish and confirm. Only `auto-approve` is added; your default permission level, other options, and existing sessions stay unchanged.
4. Refresh the session menu to verify. If no button appears or it does not take effect, keep your existing configuration and use a manual permission level rather than deleting the whole permissions table; see [current issues (Chinese)](<issues.md#preset-missing>).

<a id="migration"></a>
## 2. What to check before and after upgrading

This line does not automatically convert older prerelease settings, session choices, or records, and has no migration confirmation screen. After upgrading:

1. Check your review model, matching rules, and coverage (legacy tool lists, custom text denial rules, question-source ledgers, `permission_usage`, and `reusePastAnalyses` have been removed; leftover keys in config are ignored).
2. Make sure `concurrency.max` and `concurrency.models[].max` are not set to `0` in your config file (see table below).
3. Save and run one harmless test approval.

### Upgrading from alpha.21 / alpha.22: retired settings and new semantics

Old keys can stay in the config file (preserved on save, no longer displayed):

| Old setting | Behavior after upgrading |
| --- | --- |
| `unknownSubject` | Unrecognizable actions are always denied directly |
| `trigger.auditEverySkip` | Skip auditing is always aggregated by session and reason |
| `reviewer.reusePastAnalyses` | Cross-approval reuse is removed from the main line; enabling has no effect |
| `human.timeoutFrom` | Human wait timer always starts at manual handoff |
| `concurrency.queueMax`, `queueTimeoutMs`, `queueCountsTowardReview` | Unlimited queue length; fixed internal 180 s queue timeout that never counts toward review time |
| `concurrency.perSession` | Replaced by task-tree `concurrency.perTask` (old value not migrated; defaults to `1`, serial) |
| `ui.humanCardDuringReview` | Replaced by `ui.cardStyleDuringReview` (delegated agents and `human.timeoutMs=0` show no answerable card) |
| `ui.trace.legacyRow` | Approximate trajectory row removed |
| `language.agent` | Renamed to `language.prompt` (system prompt language, default English; old key kept as read fallback); UI, rationale, and notices follow `language.ui` |
| `ui.trace.diskKeepSessions=0`, `ui.trace.diskMaxBytes=0` | Continue to mean unlimited (no automatic deletion) |
| `concurrency.max=0` | Now invalid configuration; settings show a read-only error block until changed to `>= 1` or removed and reloaded |
| `concurrency.models[].max` set to `0`, blank, or missing | Invalid configuration; set to an integer `>= 1` or remove the row in config |
| `reviewer.timeoutMs=0` | Keeps immediate timeout; settings show “0 s = time out immediately” without blocking other edits |

Old `question-sources/` and `question-source-protection/` folders are no longer used and can be deleted after disabling and backing up. Network-share protection is now a lightweight skip (see [network shares](<#shared-drive-reads>)). Automatic reasoning effort follows the host or provider default instead of preselecting `low`.

<a id="coverage"></a>
## 3. Choose coverage

By default `enabled=true` and `mode=rules`, covering local sandbox escalations under the **Auto approval** permission level (`trigger.presets=['auto-approve']`). Like `workspace-write`, it keeps the workspace sandbox active while routing escalations to the plugin.

**`auto-approve` differs from the official experimental `auto` preset.** Official `auto` is handled by DSH alone and does not stack plugin review. If `auto` appears in `trigger.presets`, it has no effect—remove it under **Safety & appearance → Takeover presets** and save.

- There is no tool allowlist; any covered tool escalation is reviewed. `trigger.presets=[]` covers no known permission level.
- Unknown permission levels default to `trigger.unknown=skip` (host handles them); set `review` to cover them.
- `allowEscalationTo` caps the highest escalation level that may be reviewed and allowed.
- `mode=off` stops covering new requests; `enabled=false` requires host reload to unregister. Under host `never`, no approvals are dispatched.
- Headless or CI sessions using `workspace-write` are not covered by default; add `workspace-write` to `trigger.presets` if you explicitly want automatic review there.

### Delegation and forks

- **Delegated subagents:** Coverage follows the delegation root’s permission level, sharing the same task-tree serial queue with no manual fallback (`fallback=ask` does not show a human card for subagents).
- **Ordinary user forks:** Use their own permission level independently with normal human fallback. New authorization added to the source session after the fork does not carry over; subagents spawned from a fork treat that fork as their delegation root.

<a id="settings"></a>
## 4. Settings and models

### 4.1 Edit, save, and reset

Open plugin details from **Plugins → Installed → this package**. Only **Core settings** starts expanded; the other three groups stay collapsed with a one-line effective summary (click a header to toggle, click `?` on the right for field help):

1. **Core settings:** **Enable auto approval** (`mode`), default review model and reasoning effort, **When automatic review does not approve** (`fallback`), and **Review time limit (seconds)**.
2. **Safety & appearance:** **H2 static rule strictness** (strict literal paths by default / experimental recursion and auto-vars), **Allow reviewer to read network shares**, **Card style during review** (compact bar / expanded manual buttons), **Auto-approve delegated agent escalations**, and the collapsed **Takeover presets** section.
3. **Concurrency & model rules:** **Global concurrent review limit** (default `4`, clear for unlimited), experimental **Allow parallel reviews within one task** with per-task limit (off by default), and collapsed **Match review model by acting model** and **Rate-limit individual models** tables.
4. **Records, language & notices:** UI and rationale language, approval notices for the assistant, record capture level, finished sessions to keep, and **Show review records tab**.

Untouched default fields no longer repeat a default-source line; only overridden items show a badge. Yellow banners explain risks; red errors must be fixed before saving.

- **Saving and reloading:** Edit on the host machine’s loopback address and click **Save settings** (enter time limits in seconds). If a save response is slow, click **Reload**—once confirmed, inputs and summaries sync immediately, the disabled **Saving…** button clears, and late old responses do not overwrite newer drafts.
- **Clearing vs. restoring default:** Clearing global concurrency or ended-session retention sets “unlimited”; per-field **Restore default** removes your override (save to apply; concurrency returns to `4` unless overridden upstream). Per-model rate limits require a positive integer; remove the row to lift the limit.
- **When changes take effect:** Saved changes apply to new requests while in-flight reviews keep their entry snapshot. Concurrency changes affect queued requests. **Back up before setting disk retention limits**, as cleanup runs immediately on ended sessions. Wait for in-flight reviews to finish before switching accounts or credentials behind the same model name.

Config-only fields can be edited in `profiles/<profile>/cordis.patch.yml` under the host data directory (back up first and avoid saving from the UI at the same time):

```yaml
- id: approve-for-me
  name: dsh-approve-for-me
  config:
    mode: off
```

<a id="models"></a>
### 4.2 Select a reviewer

Prioritize instruction following and accuracy before speed and cost; use stronger models for long sessions or complex scripts.

Open **Review model** next to the input: pick `provider / model` in the first menu, then hover or press Right for **Auto (model default)** or a supported reasoning effort (saves immediately; Esc closes). The top line of the menu shows the current source layer.

- **Selection order:** **Session choice → delegation root’s explicit choice → acting-model rules → global default → acting model when global default is blank**.
- **Restore default:** Clears only this session’s override and dynamically shows the actual fallback target (such as a matching rule or global default).
- **Unavailable fallback:** If a session, root, or rule model is temporarily unavailable, the plugin tries the global default directly (or the acting model if blank); an unavailable explicit global default fails the review. If the UI briefly shows “unspecified,” covered requests still resolve through this chain.
- **Format and effort:** The first slash in `provider/model` separates provider from model ID. **Auto (model default)** uses the host or provider default rather than copying the acting assistant’s reasoning effort.

Exact-provider matching rules take precedence over any-provider rules:

```json
{
  "match": { "provider": null, "model": "acting-model" },
  "target": { "provider": "review-provider", "model": "review-model" },
  "effort": ""
}
```

<a id="choice-recovery"></a>
**Protection and recovery when stored choices are damaged.** If a single entry or the whole `session-models.json` file is damaged, the plugin backs it up into `session-models-backups/` and **fails closed for affected root sessions and inheriting subagents rather than silently redirecting to the global default or acting model**. Saving another session or restarting does not clear the warning; once an affected root session reselects a reviewer, new subagents inherit normally again:

1. Stop affected tasks and inspect the [backup file](<#traces-storage>) and records if needed.
2. Reselect an acceptable reviewer in each affected session’s menu and confirm it saves.
3. Re-enable coverage afterward if you turned it off while checking.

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

- **Shared deadline and queueing:** Material preparation, read-only investigation, model rounds, in-review compression, and retries share `reviewer.timeoutMs`; queue waiting is tracked separately (180 s internal cap). Cancellation and context cutoff are still checked before allowing; see [new messages and cancellation](<#new-messages-and-cancellation>).
- **Recoverable retries and tool probing:** Non-empty unparseable output (`parse-invalid`) gets 1 lightweight format-repair retry when at least 15 s remain; HTTP 429 without a retry header gets up to 2 short exponential backoffs (2 s, 5 s, releasing global/model slots while keeping the task slot); transient network or empty stream errors get at most 1 retry. If a service briefly rejects investigation tools, tools are retried after about 10 minutes or a catalog update.
- **Input trimming:** Before each call, input is estimated and older investigation excerpts or verbose agent reports are trimmed if needed.

<a id="interpreter-hints"></a>
For applicable shell commands, the plugin automatically attaches brief interpreter notes (such as PowerShell `$HOME` being a read-only automatic variable) to help the reviewer verify actual targets.

### 5.3 Concurrency and queues

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `concurrency.max` | `any` | `4` | Global concurrent review limit; an empty string means unlimited; integers of at least 1; `0` is invalid configuration (shown as an error, not treated as unlimited) | Save |
| `concurrency.perTask` | integer | `1` | Positive integer only; `0` is invalid. `1` is serial by default. Values of 2 or more enable experimental concurrency, up to 9007199254740991. The switch starts at 2 when enabled and returns to 1 when disabled | Save |
| `concurrency.models` | object[] | `[]` | At most 32 `{provider, model, max}` rows with no duplicate full routes; each row’s `max` is required and must be an integer of at least 1; `0`, blank, or missing is invalid and reported as a configuration error | Save |

- **Default per-task serial ordering:** Review starts once global, task, and model slots are available. With `concurrency.perTask=1`, arrival order within a task is held across route resolution, cross-model waits, and 429 backoffs so later requests in the same task do not cut ahead (while unrelated tasks may use freed global/model slots).
- **Experimental same-task concurrency (off by default):** Enables parallel reviews within one task; concurrent commands touching the same files or directory may run out of order or invalidate each other’s premises, noted by a persistent warning banner.
- **Queue and hung-call guard:** The queue has no length cap and shows “N ahead.” If an aborted call does not confirm exit promptly, the plugin frees its slot; if two calls to the same model remain unconfirmed, new reviews to that model pause (other models stay available) and resume automatically once fewer than two remain unconfirmed. Restart DSH if a stuck provider persists.

<a id="records-config"></a>
### 5.4 Notices, audit, and records

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `ui.inject` | string | `"all"` | `all` reports automatic approvals, denials, timeouts, failures and manual handoffs; `reject` omits automatic approvals; `off` sends no notices. Human answers do not trigger separate final notices | Save |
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

The six bundled `context.redactPatterns` cover `sk-` keys, Bearer values, password/token/API-key pairs, private-key blocks, auth headers, and credentials in URLs (custom lists replace defaults; empty disables redaction). Both disk limits default to blank (no automatic deletion); back up before enabling cleanup, which removes whole record files of least-recently-written ended sessions.

### 5.5 Language

| Field | Type | Default | Range / special value | Effective |
| --- | --- | --- | --- | --- |
| `language.ui` | string | `"auto"` | `auto` follows the host interface language, or `zh` / `en`; does not translate custom names, model names, or raw content | Save |
| `language.prompt` | string | `"en"` | `zh` / `en` for the system review prompt body (core charter, tool descriptions, dynamic tail wording, in-review compression guidance, and format-repair instruction); an old `language.agent` is used as a read fallback | Host live update; no page control |

`language.ui` sets the UI, notices, and requested rationale language (`auto` follows the host language reported by the client, defaulting to Chinese before first report); `language.prompt` separately controls review instructions (default English). Switching language does not translate older records.

<a id="results"></a>
## 6. Cards, outcomes, and command rules

- **Compact bar during review:** Shows queue or review progress with **no click required**; on narrow screens the model name truncates first so the timer and **Inspect / Take over** button stay visible. Switch card style under **Safety & appearance** to show manual buttons directly during review.
- **Yellow “Your decision needed” card:** Appears only for main sessions and ordinary forks with `fallback=ask` when AI does not approve (delegated subagents have no manual fallback), showing the reason and countdown at the top. When a tool specifies a separate working directory (`cwd` / `workdir`), the expanded card displays it alongside the arguments. Rule blocks, ceiling violations, and unrecognizable actions cannot be allowed from the card.
- **Keyboard shortcuts:** Inside an answerable card (outside edit fields and buttons), Enter allows once; **inside the card (outside edit fields), Esc denies even when focus is on a button** (unlike Esc in the model menu). If refresh fails, the old card is marked stale and paused until connection recovers.
- **Human wait timeout:** `human.timeoutMs` counts from manual handoff; `0` hides answerable cards and denies handoffs immediately without stopping automatic review. Writing “wait for my approval” in chat does not switch the session to manual mode—change the permission level directly when needed.

| Outcome / reason | Meaning and action |
| --- | --- |
| `allowed-once` | Allows this single action; check the original session for actual execution results |
| Direct H1–H3 denial | Blocked by mandatory command rules (no model call, cannot be overridden); adjust the command or use a safer approach |
| Model allowed but nothing ran | Check whether a human answered first, the request was cancelled/timed out, or the tool failed before retrying |
| Above ceiling / unrecognizable | Check the requested permission, `allowEscalationTo`, and actual arguments |
| Model did not allow | Inspect the rationale in **Review records**; adopt a safer approach or clarify authorization |
| Timeout / failure / no valid conclusion | Review incomplete (not a danger finding); check stage, model, and settings, then request again |
| Upstream rate limit (`provider-rate-limited`) | Still rate-limited after 429 short backoffs; retry later or lower that model’s concurrency cap |
| Format repair still failed | Invalid model format even after 1 repair retry; retry later or switch to a more reliable model |
| Related sources unverifiable | Check listed read gaps or unscanned ranges in the record |
| Human wait | Waiting for your decision on the card; times out to denial |
| `cancelled` / plugin stopped | Original request cancelled or plugin stopped; no danger finding |

With notices on, danger-based model denials (`prohibited` / `unsafe`) tell the assistant not to bypass the restriction.

<a id="permission-check"></a>
### How permission changes are judged

The review model judges permission changes from conversation context, with no separate local keyword guard. Agreeing to edit one file does not imply widening permissions on an entire directory; when permission changes are intended, state the target, principal, and scope clearly.

<a id="denial-help"></a>
### When the assistant asks again after a denial

1. Open **Review records** in that session to inspect the actual decision source and rationale (DSH sometimes reports automatic denials generically as “the user rejected”; the plugin annotates the true source in history).
2. If the impact is unclear, ask the assistant to inspect within existing permissions first.
3. Grant broader scope explicitly only when genuinely needed; repeating the old prompt will not rerun a denied request.

<a id="command-checks"></a>
### H1–H3 mandatory command checks

These high-risk command forms are blocked directly (cannot be disabled). H1 covers nested deletions executed by subcommands like `git submodule foreach`, and experimental H2 covers `$HOME` / `$PSHOME` read-only automatic variables inside parenthesized and multiline delete expressions:

- **H1:** PowerShell delete commands/aliases with `-Recurse` (or unambiguous abbreviations); POSIX `rm` with both recursive and force flags; CMD `del /f`, `erase /f`, `rd /s /q`, `rmdir /s /q`; and overlapping `rm -r`, `git rm -r`.
- **H2 (default `strict`):** Forced or recursive deletes whose target uses variables, command substitution, or `$env:` are blocked directly; plain `*` / `?` wildcards not hitting H1 go to the model.
- **H2 (experimental `recurse-and-autovar`):** Blocks recursive non-literal deletes plus any delete referencing `$HOME`, `$PSHOME`, `$home`, or `${home}` at any target/argument position (single-quoted `'$HOME'` counts as literal text); non-recursive single-file forced cleanup (`Remove-Item -Force $tmp`, `rm -f "$tmp"`) goes to the model.
- **H3:** `mshta` or `rundll32 url.dll,FileProtocolHandler` with an http(s) URL.

Deletion text inside search patterns, commit messages, and separate description fields is treated as ordinary data. `run_code` source goes to the model, while commands submitted separately by a program are checked as commands. Custom text denial rules (`denyPatterns`) are retired.

<a id="evidence-records"></a>
## 7. Data, read-only investigation, and records

### 7.1 What the review model sees

The reviewer receives the bound action arguments plus source-labeled user messages, formal Q&A, developer/project instructions, recent relevant steps, and summaries. Tool outputs, assistant paraphrases, and external tickets claiming “already agreed” do not grant permission.

**Long sessions:** The plugin incrementally collects all user messages and formal Q&A from the current task and relevant ancestor sessions in chronological order while thinning unrelated tool logs. Only when pure user wording overflows the model window does it call the same model for batched approval-specific semantic compression (counting toward time and usage, without altering execution history) while keeping `seq` ranges for `history_page` lookback.

The plugin trusts formal DSH Q&A paired with its question in context and can inspect relevant text attachments and command excerpts on demand. File investigation follows DSH read permissions (skipping host session logs and plugin records, while project caches readable by DSH remain accessible).

<a id="shared-drive-reads"></a>
#### Network shares

**Safety & appearance → Allow reviewer to read network shares** is off by default and applies to subsequent requests:

- **When off:** Skips explicit UNC paths (`\\server\share`), cached mapped network drive letters, and symlinks/junctions. A failed drive-type query skips that lookup once and retries next time without blocking other local reads. On Linux/macOS, only recognized network mounts and symlinks are skipped; unreadable mount tables still allow ordinary local file lookups (subject to host permissions).
- **When on:** Allows on-demand read-only access to share paths readable by DSH (still not following symlinks), without widening assistant permissions.

This switch governs reviewer file lookups only—not DSH’s own access or content already in chat. See [network mount verification (Chinese)](<issues.md#share-verification>).

| Read-only tool | Purpose and per-call limit |
| --- | --- |
| `history_search` / `history_page` | Search or read pages and raw event text across current and ancestor sessions |
| `read_file` | Read UTF-8 text slices up to 65536 bytes (reports binary status) |
| `file_info` | Inspect path type, link status, and metadata without executing anything |
| `list_dir` | List one directory level, up to 200 entries |
| `search_files` | Literal search: max depth 8, 500 files, 1 MiB/file, 16 MiB total, 200 matches |
| `find_files` | Wildcard lookup: max depth 16, 200 results, 20000 visited entries |
| `process_list` | Up to 50 process states; reads command lines only when tied by the host to a terminal of this task |
| `action_arguments` | Read serialized arguments of the bound action, up to 32768 characters |

When `pwsh` sets a separate `workdir`, relative lookup paths resolve against it (otherwise against the session directory).

### 7.2 Read review records

Open **Review records** in the session’s top tab bar (or overflow menu on narrow screens). Filter by **All / Denied & failed / Manual** (**Denied & failed** includes manual denials); delegated requests carry a **Subagent** badge. Expanded rows have three layers:

1. **Rationale and command:** Rationale, justification, working directory, and a clean command box (no appended parameter key list) with full expand and copy; redaction, capture level, or truncation is labeled clearly.
2. **Four metrics:** Review model (effort and source layer), decision source and call counts (total includes tool follow-ups and compression; non-zero attempts / format repairs / rate-limit backoffs shown separately), duration breakdown (unified in seconds with no duplicate total, plus separate tool total and execution estimate), and token usage (with cache hits).
3. **Five collapsed drawers:** Loaded on demand—reasoning, model input, system prompt, raw output JSON, and technical/audit IDs (`callId`, `reviewId`, preset, share state, persistence state, material gaps, failure codes).

- **Capture levels:** `off` stores basic outcomes; `summary` (default) adds rationales, sources, and investigation summaries; `full` adds prompts, initial materials, reasoning, and replies. Changes affect new records only.
- **Subagent records:** Root sessions hold list pointers; inspect the requesting subagent session if old or missing details are needed.
- **Execution and billing:** Check the original session for actual execution outcomes and your provider dashboard for actual billing.

<a id="trace-redaction-limits"></a>
**Redaction limits:** Output redaction masks common secret shapes matching `context.redactPatterns`, but paths, arguments, or error text can still contain private details—inspect files before sharing.

<a id="traces-storage"></a>
### 7.3 Data locations, retention, and cleanup

Runtime files live in `$DSH_HOME/approve-for-me/` (`~/.dsh/approve-for-me/` when unset): `session-models.json` (up to 200 session choices; backs up up to 3 damaged copies in `session-models-backups/`, see [recovery](<#choice-recovery>)), `reviews/` (per-session records with paging and incremental long-field reads), `install-state.json`, and `audit.log` (2 MiB per file, 2 rotated backups, ~6 MiB total; also logged to host stderr). Legacy `question-sources/` and `question-source-protection/` directories can be deleted after disabling and backing up.

Both disk limits default to blank (no automatic deletion). When set, cleanup removes whole record files of least-recently-written ended sessions. Do not share one data directory across separate DSH instances.

<a id="troubleshooting"></a>
## 8. Troubleshooting

| Symptom | Check and action |
| --- | --- |
| Settings, permission option, or client missing | Verify DSH is `0.3.0-rc.1`–`rc.5`, package version matches, and plugin is enabled; restart and check startup logs |
| No response after re-enabling, or restart notice | Check that both the top package switch and the lower **Included components** switch on the plugin details page are on and running; if DSH cold-started while disabled before re-enabling, restart DSH safely as prompted and refresh |
| Updating with the branch address says “already installed” | DSH deduplicates by address string; install with a new prerelease tag (e.g. `#v0.3.0-alpha.24`) or commit hash, or uninstall first then reinstall the branch address |
| Settings show only a configuration error block | Set `concurrency.max` or `concurrency.models[N].max` to an integer `>= 1` (or delete the key/row) in config as instructed and reload |
| Save fails or read-only | Open settings via the host machine’s loopback address and fix highlighted errors; back up before fixing broken config files |
| Model unavailable, parameter error, or route timeout | Verify effective selection layer, catalog, credentials, and remaining time; services that briefly reject tools recover after ~10 minutes or a catalog update |
| Failed to prepare review input | Input still exceeded the window after compression or a source was unreadable; inspect **Material gaps** and failure codes in the record |
| Format error (`parse-invalid`) | Retries once when `>= 15` s remain; switch to a more reliable review model if persistent |
| Upstream HTTP 429 rate limit | Automatically backs off twice (2 s, 5 s) when no retry delay is provided; retry later or lower that model’s concurrency limit |
| Notice that the review recipient changed | Check whether the notice says data was already sent, verify usage and config, then decide whether to continue |
| Notice about same-task concurrency or changed premises | Turn off the experimental concurrency switch to restore serial reviews; recheck changed files before retrying |
| Plan change or revocation during review | Click **Reject** on the card or cancel the request in DSH, and verify tool results |
| Fork or subagent did not trigger approval | Check the session’s actual permission level, host approval policy, and whether the action actually crossed the sandbox boundary |
| Local investigation returns nothing | Check `FS_*`, `CWD_UNKNOWN`, or `PATH_DRIVE_UNVERIFIED` status and host file permissions |
| Records empty or missing | Distinguish no escalation, uncovered level, hidden tab, earlier pages, or cleanup; check tool results in the session |
| Notice that only basic risk grading applies | Bundled policy file failed to read; pause auto-approval, verify the installed package, and restart |
| Later requests keep timing out in queue | Check for active reviews in the same task, global/model concurrency caps, and provider reachability; restart DSH if stuck |
| Missing permission row or `unknown preset` after uninstall | Switch the default permission level back to a standard level (such as `workspace-write`) before removing plugin entries |

Report issues on [GitHub Issues](<https://github.com/MC5Spear/dsh-approve-for-me/issues>) with plugin version, DSH/Node/OS versions, reproduction steps, and redacted records (strip keys, private paths, raw chat, and token URLs).

<a id="uninstall"></a>
## 9. Disable, uninstall, and recover

1. In **Core settings**, set **Enable auto approval** to **Off (DSH handles approvals)** (`mode=off`), save, and let in-flight reviews finish.
2. Back up profile config and `$DSH_HOME/approve-for-me/` if you want to keep data.
3. Switch default and active sessions back to a standard permission level such as `workspace-write`.
4. Disable in plugin management or remove from the target profile (using `web` as an example):

```powershell
dsh plugin --profile web remove dsh-approve-for-me
```

Restart safely and refresh. Disabling or uninstalling keeps settings and runtime data by default; when re-enabling later, confirm both the top package switch and the lower **Included components** switch are on, and restart if prompted.

- **If uninstall errors:** Stop DSH and run the CLI `remove` command above, then restart and confirm.
- **Full config cleanup** (only if you do not plan to reinstall): Stop DSH, back up `profiles/<profile>/cordis.patch.yml`, remove the `approve-for-me` entry, and once no sessions reference it, remove only `auto-approve:` and its sub-lines from `config.presets` under `- id: permission`.
- **Full data cleanup:** Stop all DSH instances using the directory, back up if needed, and delete `$DSH_HOME/approve-for-me/`.

## License

See the [MIT license](<../LICENSE>), [third-party notices](<../NOTICE>), and the [Apache-2.0 text](<../LICENSES/Apache-2.0.txt>).
