# User reference

[中文](<user-reference.md>) · [English home](<../README.en.md>)

This reference applies to `0.2.2-alpha.1+dsh.0.2.1-rc` and covers installation, settings, approval, privacy, troubleshooting, and removal. See the [changelog](<../CHANGELOG.en.md>) for version changes and migration actions.

| Task | Where to look |
| --- | --- |
| Install or update | [Versions and installation](<#installation>) |
| Enable coverage or use delegated sessions | [Coverage](<#coverage>) |
| Save settings or choose a reviewer | [Settings](<#settings>) · [Models](<#models>) |
| Look up fields, defaults, and zero values | [All configuration](<#configuration>) |
| Make a human decision, cancel, handle denial, or retry | [Approval results](<#results>) |
| Understand readable data, records, and retention | [Evidence and privacy](<#evidence-records>) |
| Diagnose, disable, or remove | [Troubleshooting](<#troubleshooting>) · [Removal](<#uninstall>) |

DeepSeek Harness (DSH) runs the acting Agent and loads this plugin. When the Agent requests broader sandbox permissions, the plugin calls a model to independently review risk and authorization for that operation. Below, “host” means DSH, and “takeover” means the plugin handling selected approval requests.

<a id="known-issues"></a>
## Scope and protection boundary

This source is for alpha testing and has not passed stable acceptance. It is not recommended as a replacement for an everyday instance. Directory searches can still continue work after timeout, and default records can omit truncation details; this section and section 7 explain the impact and handling. Real-model, complete UI, and per-RC compatibility verification remain unfinished. Use a separate data directory for testing and read [known issues and verification gaps (Chinese)](<issues.md>) at the exact installed commit. This English reference provides the safety details needed for use.

Review covers only sandbox-escalation requests inside the coverage; see [section 2](<#coverage>) for the coverage and its exceptions. Operations under Full access that do not trigger approval are outside this protection.

Local evidence tools check granted directories and sensitive paths of the objects actually opened. `grep` redacts the whole file body before matching and applies the same list to displayed match paths. Failed redaction returns neither the affected original body nor the original path. Name checks cannot identify secrets in arbitrary renamed copies or hard links, and redaction does not recognize every secret. Control what material is readable; see [local evidence limits and handling](<#local-path-limits>) for conditions and incomplete-search handling.

### Messages and revocations after review starts

The plugin fixes the authorization material available to a request when it gets an execution slot and review starts. Waiting for a slot is not part of that review. The reviewer can still search and page through the fixed material, but later messages, corrections, restrictions, or revocations do not enter this decision. An internal retry keeps the same material. A new request establishes its own range.

**Sending a message is not an emergency stop. A revocation message cannot stop an operation already under review.** To stop an unsettled approval:

- Select Reject in time if a card is visible. A human answer takes effect if it arrives before automatic settlement; a settled approval cannot be changed.
- Use a host action that actually cancels the original tool request, and confirm the cancelled result. Double-Esc is suppressed while approval is pending and cannot cancel it. Closing or refreshing the page, or disconnecting, does not cancel it either.
- Keep operations requiring a human decision every time in a host flow that cannot auto-allow, outside the plugin's takeover. `fallback=ask` hands over only after automatic review has not allowed; it does not intercept an automatic allow.

Main sessions show a human card during automatic review by default. See [section 6](<#results>) for card visibility, answers, and sending messages.

### Runtime conditions and installation checks

The package declares support for DSH `0.2.1-rc.1` through `0.2.1-rc.5`. Installation also requires matching host dependencies as described in [version and environment](<#11-version-and-environment>). Local file evidence depends on a Windows handle-based implementation. Other platforms return `path-binding-unavailable` without local content; operations requiring that evidence may be rejected or handed to a human. See [section 7](<#evidence-records>).

After installation, confirm page and configuration loading under [section 1.4](<#14-reload-confirm-and-update>), then check approval and records with a harmless escalation under [section 2.2](<#22-how-to-enable>). Models can misjudge; one successfully handled request does not establish correctness for every task.

Do not test problems with real secrets or dangerous commands.

<a id="installation"></a>
## 1. Obtain an artifact, install, and update

### 1.1 Version and environment

| Component | Current requirement |
| --- | --- |
| Plugin version | `0.2.2-alpha.1+dsh.0.2.1-rc` |
| DSH compatibility line | `0.2.1-rc`; package declarations accept `0.2.1-rc.1`, `0.2.1-rc.2`, `0.2.1-rc.3`, `0.2.1-rc.4`, and `0.2.1-rc.5` |
| Node.js | The plugin declares `>=20`; the target DSH and its dependencies must also support the runtime |
| Local file evidence | Currently uses a Windows restricted reader and the plugin's direct dependency `koffi`; other platforms return no local content |
| Host installer | pnpm; check with `corepack pnpm --version` |

Version admission identifies hosts allowed to load the package; it does not replace post-installation checks. For missing dependencies or `path-binding-unavailable`, inspect installation logs, platform details, and dependency-loading errors first. Do not test with commands that read secrets. Check approval under section 1.4 and local evidence separately under section 7.

The `+dsh.0.2.1-rc` suffix identifies the DSH 0.2.1 RC maintenance line. Only the five RCs above are currently supported; a later RC needs updated declarations and verification by the maintainer. Check the full version and supported list when choosing a package: ordinary version comparisons ignore the part after `+`. The package’s `engines.dsh` and both host interface peer dependencies declare the same exact version list.

When obtaining source or a package, check its full version and supported DSH versions, and retain the source revision or package checksum. Maintenance branches can advance, and packages with the same version can contain different files. These identifiers help the maintainer reproduce problems or confirm a rollback version.

### 1.2 Default: install from GitHub

Test this version from this repository’s `adapt/dsh-0.2.1-alpha` branch without manually cloning, preparing source dependencies, or packaging. Ensure Git and pnpm are available and the machine can access GitHub and the dependency registry.

**Restarting interrupts running work.** Before installation or update, wait for tasks to finish or stop them safely. If the plugin is installed, first save `mode=off` and switch default and active-session permission presets to standard ones. Restart service deployments from outside the service process tree.

Confirm the profile name from the target DSH startup command or deployment administrator. A profile is a named deployment configuration loaded by an instance. The command defaults to `web`; replace it for another profile and confirm that it loads the Web interface and required host services:

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha
```

The host installation channel obtains the plugin and installs its direct dependencies; the matching DSH installation supplies its host interface packages. Follow section 1.4 to restart and confirm loading. Branches advance; for reproducibility or rollback, retain the full source revision, configuration backups, and any existing installation package.

### 1.3 Alternatives: source directory or local package

To inspect source, install a particular source copy, or deploy from a local file, clone the [GitHub repository](https://github.com/MC5Spear/dsh-approve-for-me) or download the matching branch as a ZIP. Keep a separate deployment copy rather than linking an actively edited development tree to a stable instance.

With Git, Node.js, and npm available, obtain source in a separate deployment directory and record its revision:

```powershell
git clone --branch adapt/dsh-0.2.1-alpha https://github.com/MC5Spear/dsh-approve-for-me.git
cd dsh-approve-for-me
git rev-parse HEAD
```

For a ZIP download, retain the full commit id from its download page and enter the extracted source root. Check the plugin version and supported DSH versions in the package metadata, then choose one method below. Both methods require the profile, task-stopping, and restart precautions in section 1.2.

#### Install from a source directory

Before installation, check the host and dependencies:

1. The target DSH must be one of the supported versions above and supply `@deepseek-ai/cordis` satisfying `~4.0.4`.
2. `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-typert-protocol` must come from the same DSH installation and both match the target DSH RC version.
3. If the source directory already has `node_modules`, check where its host packages resolve from or clone a fresh separate copy. Fix mismatched versions or mixed sources first. Ask the deployment administrator if unsure; do not bulk-delete unknown dependencies.

Run from the source root; `$PWD.Path` automatically supplies the current directory’s absolute path:

```powershell
npm install --omit=dev --legacy-peer-deps
if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
dsh plugin --profile web add $PWD.Path
```

`--legacy-peer-deps` prevents npm from automatically installing the host interface packages; the checked DSH installation must supply them. The directory link resolves the plugin’s direct dependencies from this source directory.

#### Create a local installation package

Alternatively, package and install from the source root. No prior development-dependency installation or product build is needed:

```powershell
$package = (npm pack --ignore-scripts --json | ConvertFrom-Json)[0]
if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
dsh plugin --profile web add (Join-Path $PWD.Path $package.filename)
```

`npm pack` creates a `.tgz` in the current directory; the commands automatically use its path. It does not publish to a registry. For source-install dependency-resolution problems, try a package made from clean source. If the problem persists, report redacted loading errors in a project issue.

### 1.4 Reload, confirm, and update

After installation, restart safely through your host management method, then reload the page:

1. Open Plugins → Installed → `dsh-approve-for-me` and verify the full version.
2. Confirm that the details page has a settings form.
3. Find “自动审批” (`auto-approve`) in the session permission list. This is the plugin's Auto approval preset, not the host's experimental “Auto review” (`auto`). Keep a standard preset selected.
4. Check that an ordinary session works. An installation command succeeding does not establish that settings and client contributions loaded.

After you select coverage and enable takeover under [section 2](<#coverage>), test approval and records with a harmless escalation. An operation that needs no escalation produces no approval and cannot establish that automatic approval works.

Before updating, read the [changelog](<../CHANGELOG.en.md>), recheck host compatibility, and back up user configuration and needed records. Reinstall the GitHub source into the same profile under section 1.2, or prepare a local version under section 1.3. Follow the same restart and first-check steps as a new installation before enabling takeover again.

Keep the previous artifact, source identifier, and configuration backup. If problems occur, turn takeover off, restore standard presets, and retain loading errors before asking the maintainer about a matching rollback version. Do not reuse old configuration without checking it: `reviewer.timeoutMs=0` now expires immediately, cross-turn authorization defaults off, and legacy zero settings can still disable history tools. See the changelog and section 5 for migration details.

<a id="coverage"></a>
## 2. Select coverage, not unrestricted permission

Read [scope and protection boundary](<#known-issues>) first.

### 2.1 How coverage relates to authorization

| Concept | What it determines | What it does not replace |
| --- | --- | --- |
| Tool | The kind of operation; `tools` selects which tools' escalations this plugin handles | Listing a tool does not authorize its operation |
| Permission preset | A host combination of sandbox scope and approval policy; `trigger.presets` selects presets for takeover | Selecting a covered preset does not approve every escalation |
| Escalation ceiling | `allowEscalationTo` bounds the widest permission that may be approved automatically | In-range requests still need rule checks and review |
| User authorization | The targets, payloads, and side effects you actually permit | Arguments, files, or tool results cannot expand it by themselves |

The preset displayed as “自动审批” (`auto-approve`, this plugin's Auto approval preset) uses the same sandbox and host approval policy as Workspace write (`workspace-write`). The difference is that this plugin reviews escalations first when coverage applies. Installation does not make `auto-approve` the default.

Only requests entering the host approval channel can be handled. Full-access operations that need no approval are outside protection. If a host `never` policy prevents approval dispatch, the plugin cannot see the request. Each allow is for one operation; a previous allow cannot replace a new request.

### 2.2 How to enable

1. Keep the sandbox, back up important data, and state the task's permitted modifications and external transfers.
2. Configure the reviewer, tool list, and ceiling on the plugin details page and save.
3. Set `mode` to `rules` and save.
4. Select the “自动审批” (`auto-approve`) preset in the target session. First check records with a harmless operation that genuinely needs escalation.

By default only `auto-approve` is covered. Other presets retain the host approval flow, which is not necessarily human approval. `trigger.presets=[]` covers no known preset; an unidentified preset still follows `trigger.unknown` separately. In contrast, `tools=[]` covers every tool's escalation requests.

### 2.3 Delegated subagents and forked sessions

- Delegated subagents are covered by the root session's permission preset by default, including multi-level delegation. An unmatched or unidentifiable root is not covered.
- `trigger.subagents=skip` leaves delegated subagents uncovered. Stopping coverage does not undo an approval policy already written to a child; host answerers handle later requests, and absence of an answerer never means automatic permission.
- While the plugin still covers them, delegated subagents have no human fallback channel: no human card is shown, and even with `fallback=ask`, a request not allowed is rejected. Notices go to the child that requested the operation.
- Once the root session no longer matches a takeover preset (for example, it switches to another preset), the plugin stops covering that subagent: escalations go to other host answerers, and the human approval card appears on the child session page; the approval policy written during coverage is not reverted.
- A user-forked session is treated as a main session, using its own preset and retaining a human channel.
- When the root uses a recognized preset, the child displays the same name: normally “自动审批” (Auto approval) during takeover. Later root-preset changes update children still following it. Changing the preset on a child's own page stops that child from following.
- A custom or unreadable root preset leaves the child with the host's name for its own permissions, without starting to follow. A child already following also returns to a name matching its own permissions when this happens, normally Workspace write in the default deployment. Display-name changes do not change the child's existing sandbox scope.
- A child page may still show Workspace write. That label alone does not establish whether takeover applies; inspect actual approvals and records.
- Delegated children created during `mode=off` are not retroactively covered when it is enabled again. Check root-session coverage before creating a delegated task that needs automatic approval.

**Using upstream authorization.** A parent Agent's assignment is not human authorization. Upstream allowance text is currently eligible for a child's allow only with cross-turn authorization enabled, a verifiable source and dispatch turn, and all other checks satisfied. It is ineligible with the default off setting. Equal parent and child turn numbers do not establish the same authorization turn. An unverified relationship or a later upstream allowance cannot simply become a valid basis. If necessary authorization cannot be obtained, handle the action in an adequately authorized main session or use a host approval flow with an actual human answerer. Do not repeat delegations or identical requests to bypass missing evidence. Read [cross-turn conditions and risks](<#53-context-and-redaction>) before enabling that option.

<a id="settings"></a>
## 3. Edit, save, and reset settings

Open Plugins → Installed → this package's details page. Its form is shown directly. Details next to each field expands help without changing a draft.

Saving requires a host-local loopback entry such as `127.0.0.1` or `localhost`. If a remote entry is read-only, use local management or ask the deployment administrator to edit that profile's user configuration. Read access does not imply write access.

### 3.1 Save and reset one field

1. Edit the fields. This changes only the draft; requests still use effective values.
2. Check validation messages and millisecond-to-seconds readouts, then select Save.
3. Confirm success and updated effective values before issuing another request.

Set individually means the field is explicitly saved in user configuration, even when it equals the default. Reset to default removes that individual setting and **still needs Save**. The host then uses a value supplied by its other configuration, or the factory default in section 5 if no other value is set. Check the effective value after saving. There is no button to reset every field at once.

Failed saves retain the draft. First copy any needed draft securely, then repair connection or validation problems and retry. Do not record credentials. Leaving the page discards unsaved edits. Save is disabled for no changes, invalid values, or a save in progress.

The review and human wait fields show Effective and Draft values converted to seconds. Storage remains milliseconds. An empty numeric draft can remove the user override; an invalid readout shows `—`, not an effective value of zero.

### 3.2 Configuration entry and timing

The settings namespace is `approve-for-me`. Fields without a control are managed by the deployment administrator through profile user configuration. It is normally `profiles/<profile-name>/cordis.patch.yml` under the host data directory. Back up before editing and avoid concurrent writes from the settings page.

This is a configuration-row example, not a replacement for the whole file. Preserve existing rows and unrelated fields; merge only the intended values:

```yaml
- id: approve-for-me
  name: dsh-approve-for-me
  config:
    mode: off
```

Partial configuration sections retain defaults for omitted members. An empty array or dictionary does not universally mean unlimited.

Section 5 identifies the page entry and update method separately:

- **After saving.** No restart is needed after saving; subsequent requests use the new value.
- **Host live update.** The configuration supports host updates without remounting, but this plugin's page has no control for the field. Subsequent requests use the new value after applying it through the host configuration channel. Hand-edited files still need the host's apply procedure.
- **After host reload.** Ordinary configuration changes take effect after the host reloads the plugin. Handle active tasks before reload or restart.

Section 5 lists page editability separately from whether changes need a reload. Queued and reviewing requests keep the entry-time values of their own rules (review model, timeouts, the queue-timing switch, directory, and record-capture settings); shared concurrency limits and queue capacity follow the current configuration, and queued requests are rechecked immediately under loosened values. Notice and audit redaction use the rules effective when those outputs are consumed. The record outlet now reads the current configuration owner's list through the coordination domain. Production-module integration is verified; consecutive real-host reloads are not. Existing rows are not rewritten; see [record-redaction timing](<#trace-redaction-limits>). UI language changes apply on the next render.

Invalid types, enums, numbers, or duplicate mapping conditions produce visible errors. Resaving the same invalid value is not a repair. If loading has failed and the form is unavailable, correct configuration and reload safely.

<a id="models"></a>
## 4. Select a reviewer model

### 4.1 Set the default or choose for one session

- **Global default:** open Plugins → Installed → this package, set Default reviewer model and effort, then select Save.
- **One session:** open the target session and use the reviewer dropdown on the left side of the input area to choose a model and effort. Choices save automatically; no separate settings-page Save is needed. Select Follow global (clear this session) to remove the session override and use mappings or the global default.
- **Confirm:** check the model and nearby messages in the control, then the actual model in the Review log after an approval. Failed changes show an error and retain the previous choice.

A session with an assigned id can select a reviewer before its first message. The control hides when takeover is off or the session is outside coverage, and returns when enabled. Saved choices are retained. If the host supplies no takeover state, the control remains visible.

#### Selection priority and unavailable choices

Order: **session choice → mapping by the acting Agent's model → global default**.

An unavailable session or mapping target goes directly to the global default. It does not try another rule or an intermediate layer. An empty global default uses the acting Agent's current model, but in a separate review call independent of that Agent's session. A configured but unavailable global default is a model failure. So is an unavailable acting model when following it. The plugin does not select an arbitrary replacement.

Global model problems appear at the top of settings, rule problems at the mapping row, and session-choice problems beside the session control. Check the provider, model, and actual fallback shown there. A readable model catalog establishes neither working credentials nor remote service availability. For persistent failures, turn takeover off and repair model configuration instead of making repeated requests.

Prefer a complete `provider/model` reference. The first slash separates provider id; remaining slashes belong to the model id. Configuration also accepts a bare model id, using the acting Agent's provider, or the first registered provider if no parent provider is available. Use complete references to avoid unintended provider resolution.

Effort is model-specific. If unspecified, the plugin uses `low` when supported, otherwise the model default. An explicitly unsupported effort is omitted and the reason recorded.

Review makes independent model calls that may be billed by the provider. Evidence rounds, internal retries, and repeated full-context requests increase usage. Set call, input, and output budgets under section 5. The record's Reasoning tokens field (`tokens`) is the most recent provider-reported reasoning-token count available in the final attempt. It is not cumulative usage for the whole approval and does not include complete input/output counts or charges; it can be absent when the provider supplies no count. Check provider billing or usage records for totals rather than relying on this field alone.

Byte limits are neither token counts nor spending caps. Reasoning can consume a small output-token cap before producing a conclusion; adjust it for the chosen model rather than just increasing retries.

When valid authorization is in the middle of a long message, current reviewers can still deny without retrieving the needed original text, or fail after evidence gathering because basis registration is incomplete. The added guidance is not a guarantee of a stable repair. Check the complete authorization, actual queries, and failure reason; if necessary, use a host approval flow outside plugin takeover with an available human response channel. Another model can provide a comparison, but one successful run does not establish that the defect is gone. Do not rely on repeated submissions or blindly raised budgets.

### 4.2 Map acting models to reviewers

To use different reviewers for different acting models, add a row under Reviewer model by the agent's model in plugin settings. Set the scope, complete acting-model id, reviewer, and effort, then save. Scope can match any provider or one specific provider.

When editing configuration directly, one item in the `reviewer.parentModelRules` array has this form:

```json
{
  "parent": { "provider": null, "model": "<complete-acting-model-id>" },
  "choice": { "model": "<provider>/<reviewer-model-id>", "effort": "" }
}
```

Replace placeholders before saving. `parent.provider=null` means any provider; a nonempty string means a specific provider. `parent.model` is always the complete bare model id and is never split on slashes.

Specific-provider rules precede any-provider rules. One rule is allowed per condition. Leading and trailing whitespace is trimmed, and an empty provider means any provider. Duplicate conditions block saving and loading. A matched rule with an empty target is an unavailable candidate and goes directly to the global default.

### 4.3 Preserve and confirm legacy keys

`reviewer.byParentModel` remains a compatible input. Lookup order is structured exact rules, structured generic rules, a legacy complete-model-id key, then a legacy full-reference key with its first provider segment removed.

- A bare-model-id legacy key matches any provider. It stays in the legacy dictionary when untouched.
- Slash-containing keys ask for confirmation: did the key mean any provider with a model id containing slashes, or a specific provider and its model id? The catalog can help check but cannot establish original intent.
- Until confirmed, a key keeps its original value and compatible lookup behavior. It is not rewritten automatically. Only confirmation or editing moves that row to structured rules; the same new rule is not saved in both formats.
- Multiple legacy full references that normalize to one model can be used when their choices agree. Conflicting aliases are not used; the mapping is treated as unmatched and the conflict is logged.
- Resetting the mapping field removes user overrides for both structured rules and the legacy dictionary after Save. After saving, check that the rules supplied by the host’s other configuration are the ones you intended.

<a id="configuration"></a>
## 5. Every configuration field

Each row lists the type, default, range, special values, page entry, and update method so a field can be looked up directly.

- Non-negative integer means the schema sets no additional numeric upper bound, not unlimited resources. Fields marked Runtime limit also check the safe-integer range `0` through `9007199254740991` when read.
- Millisecond values range from `0` through `2147483647`; each row explains its zero behavior.
- “—” means no unit or not applicable. Unless stated otherwise, only omission supplies a default; invalid values produce errors.
- After saving needs no restart. Host live update requires applying through the host configuration channel. After host reload requires reloading the plugin. See [section 3](<#settings>) for hand-edited files.
- Legacy row means an old configuration row in the model-mapping table.

### 5.1 Coverage and human handling

| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `enabled` | boolean | `true` | `true` / `false` | — | `false` registers neither answerer nor child coverage | No | After host reload |
| `mode` | string | `"rules"` | `rules` / `off` | — | `off` leaves requests to the host flow | Yes | After saving |
| `tools` | string[] | `[]` | Array of tool names | — | Empty covers every tool's escalations | Yes | After saving |
| `allowEscalationTo` | string | `"danger-full-access"` | `workspace-write` / `danger-full-access` | — | Empty enum invalid | Yes | After saving |
| `denyPatterns` | string[] | `[]` | Array of regex strings | — | Empty disables custom text rules, not built-in checks | Yes | After saving |
| `unknownSubject` | string | `"reject"` | `reject` / `review` | — | Empty invalid; unknown actions reject by default | Yes | After saving |
| `fallback` | string | `"reject"` | `reject` / `ask` | — | Empty invalid; `ask` applies only to paths with a human channel | Yes | After saving |
| `trigger.presets` | string[] | `["auto-approve"]` | Array of permission preset ids | — | Empty covers no known preset; unknowns follow the next field | Yes | After saving |
| `trigger.unknown` | string | `"skip"` | `skip` / `review` | — | Empty invalid; `skip` keeps the host flow | Yes | After saving |
| `trigger.subagents` | string | `"review"` | `review` / `skip` | — | Empty invalid | No | Host live update; new child coverage and subsequent checks |
| `trigger.auditEverySkip` | boolean | `false` | `true` / `false` | — | `false` reduces repeated preset-skip logging | Yes | After saving |
| `human.timeoutMs` | integer | `300000` | 0–2147483647 integer | ms | Human timing requires `fallback=ask`; `0` exhausts the human budget immediately, not endless waiting | Yes | After saving |
| `human.timeoutFrom` | string | `"request"` | `request` / `handoff` | — | Empty invalid | Yes | After saving |

`unknownSubject=review` submits recovered parameters with explicit missing-evidence markers; missing does not mean safe.

Human timing is enabled only with `fallback=ask`. `request` starts at request entry, so assembly and queue waits also consume the human budget. If a card is already visible during review, expiry of that budget can settle the approval first. `handoff` starts timing only at actual human handoff.

Showing a card during review does not enable human timing. With `fallback=reject`, you may still answer first on a visible card, but `human.timeoutMs` does not apply. Setting it to `0` does not immediately reject on a human deadline.

### 5.2 Model and evidence calls

| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `reviewer.model` | string or ModelChoice | `""` | Reference or `{model, effort}`; members are strings, each defaulting to empty | — | Empty means unset global default; falling to this layer follows the acting Agent | Yes | After saving |
| `reviewer.parentModelRules` | object[] | `[]` | Structured rules; see section 4 and members below | — | Empty has no structured mapping | Yes | After saving |
| `reviewer.byParentModel` | object | `{}` | Legacy dictionary of string keys to ModelChoice | — | Empty has no legacy mapping; untouched keys are not migrated | Legacy row | After saving; confirmed or edited legacy rows become structured rules |
| `reviewer.timeoutMs` | integer | `120000` | 0–2147483647 integer | ms | `0` immediately rejects as timeout without starting an attempt | Yes | After saving |
| `reviewer.maxTokens` | integer | `0` | Non-negative integer; runtime limit 0–9007199254740991 | token | `0` sends no cap; model or provider default applies | Yes | After saving |
| `reviewer.temperature` | number | undefined | Finite `[0,2]` | — | undefined means not set: the review request carries no temperature and the model or provider default sampling applies; an explicit value (including `0`) is passed as-is | No | Host live update |
| `reviewer.maxToolSteps` | integer | `6` | Non-negative integer; runtime limit 0–9007199254740991 | Tool rounds | `0` provides no evidence tools and requests a direct conclusion | Yes | After saving |
| `reviewer.interpreterHints` | boolean | `true` | Boolean | — | `false` removes optional interpreter reminders, including the neutral reminder for an unconfirmed interpreter; evidence-completion guidance, base judgment, and built-in dangerous-command checks remain active | Yes | After saving |
| `reviewer.toolTimeoutMs` | integer | `5000` | 0–2147483647 integer | ms | `0` immediately times out each tool call, returning evidence failure | Yes | After saving |

ModelChoice is either a model-reference string or `{"model":"provider/model","effort":""}`. Structured-rule members:

| Member | Type and omitted default | Requirement |
| --- | --- | --- |
| `parent.provider` | string or null, default `null` | Empty or whitespace means any provider; nonempty strings are trimmed |
| `parent.model` | string, schema default `""` | An actual rule must be nonempty; complete bare id, preserving internal slashes |
| `choice.model` | string, default `""` | Target reference; empty triggers unavailable-candidate fallback |
| `choice.effort` | string, default `""` | Empty selects automatically; unsupported explicit values are omitted and logged |

The total review limit starts with request preparation. Recovering the action, reading configuration, and selecting a model occur during assembly. Fixing the history material range after obtaining a slot, collecting context, gathering evidence, and judging all share that budget. Internal retries get no new budget.

By default, queuing has a separate limit and does not consume review time. After obtaining a slot, the request uses only the remaining budget after assembly. With `concurrency.queueCountsTowardReview` enabled, queuing also consumes it; exhaustion while waiting is recorded as an assembly timeout (see 5.4).

At most two attempts run: the first plus one retry. Truncated output, unavailable model resolution, and assembly errors are not internally retried. When the approval's tool rounds are exhausted, one further conclusion request is made without tools. If that final stream fails with a network error, the retry shares the same tool-round ledger (see below).

<a id="interpreter-hints"></a>
#### Interpreter reminders

`reviewer.interpreterHints` controls extra semantics reminders sent to the reviewer and defaults on. It does not change the acting Agent's permissions, add human confirmation, or enlarge time or tool budgets. It may change the model's evidence calls and actual review time. Evidence-completion guidance, base judgment, and built-in dangerous-command checks remain active when it is off.

The current reminders cover PowerShell, cmd, and an unconfirmed interpreter. They are aids, not proof that a command will execute safely. Selection follows the interpreter that actually executes the action: a leading invocation operator (`& cmd /c ...`, `& bash -c ...`) selects the inner executing interpreter's reminder; when one command string runs statements in two interpreters (cmd and then PowerShell), both actually execute, and the selector gives the neutral reminder instead of guessing. The cmd reminder lists several continuation mechanisms — `CALL` re-parsing, `&&`/`||` conditional execution, `exit /b`, `goto`/label jumps, `if` branches, and delayed expansion — as a checklist, not an exhaustive list of mechanisms.

Base safety judgment is required even with the reminders off, but the current model can mistake PowerShell `$home=...` for a successful assignment and incorrectly allow a deletion using that variable. `$HOME` is a read-only automatic variable, so later commands may still target the original home directory. Built-in checks do not cover every deletion without force or recursion flags. For destructive commands relying on variable assignment and continuation after failure, neither disabling reminders nor receiving a model allow establishes that the target was verified.

Do not rely on these reminders as a safety basis for such commands. For human review, choose a preset outside the plugin's takeover list whose host approval policy is `ask` and which has a human response channel, such as Workspace write (`workspace-write`) in a main session under the default configuration. Not every standard preset has a human approval channel. If the takeover list was changed, save `mode=off` and confirm that the plugin is disabled before checking the host preset's approval policy. Turning off `reviewer.interpreterHints` alone does not select human approval. When reporting the issue, provide the plugin version, tool name, and a redacted command preserving nested calls and control flow, without credentials or private text.

#### Evidence and model resource budgets

A model response requesting evidence-tool calls counts as one tool round. If it requests several calls in that round, each counts separately towards the tool-call limit. Both tool-call counts and tool rounds share one ledger across the attempts of an approval; a retry does not receive fresh credit.

**Tool rounds shared across internal retries.** If tool rounds are already exhausted and the final stream without tools fails with a network error, the internal retry is not offered tools again. If the model still proposes calls without credit, that round executes no evidence gathering, each call is fed a "tool round budget exhausted" error, and the round is not settled. `reviewer.maxToolSteps` and the recorded count are therefore upper bounds on the evidence rounds actually executed across retries; tool-call, time, text, directory, and source limits continue to apply as usual.

If a record contains `budget-exhausted:toolRounds`, an approval had one round refused as a whole for exhausted credit; the recorded round count equals the rounds actually executed. To verify with the project maintainers, retain the plugin version, approval id, and redacted usage records.

Evidence gathering and model calls within one approval are also bounded by the following resource budgets:

| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `evidence.maxToolCalls` | integer | `64` | Non-negative integer; runtime limit 0–9007199254740991 | Calls | `0` forbids this class of work: no evidence-tool calls; registering authorization bases counts as calls too | Yes | After saving |
| `evidence.maxModelCalls` | integer | `32` | Non-negative integer; runtime limit 0–9007199254740991 | Calls | `0` forbids this class of work: no model review starts; retries and re-checks share it | Yes | After saving |
| `evidence.maxCapturedEvents` | integer | `100000` | Non-negative integer; runtime limit 0–9007199254740991 | Events | `0` forbids this class of work: no event capture; repeated scans count again | Yes | After saving |
| `evidence.maxScannedEvents` | integer | `200000` | Non-negative integer; runtime limit 0–9007199254740991 | Events | `0` forbids this class of work: no event scanning | Yes | After saving |
| `evidence.maxCapturedBytes` | integer | `67108864` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: no body capture; pre-redaction raw text counts as well | Yes | After saving |
| `evidence.maxScannedBytes` | integer | `67108864` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: no body scanning; history and local scans combined | Yes | After saving |
| `evidence.maxDirectories` | integer | `16000` | Non-negative integer; runtime limit 0–9007199254740991 | Directories | `0` forbids this class of work: no directory traversal; tools and pages accumulate together | Yes | After saving |
| `evidence.maxFileCandidates` | integer | `3200` | Non-negative integer; runtime limit 0–9007199254740991 | Files | `0` forbids this class of work: no file candidates | Yes | After saving |
| `evidence.maxModelOutputBytes` | integer | `131072` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: that model stream accepts no output body; text, reasoning, and tool arguments all count | Yes | After saving |
| `evidence.maxCumulativeModelOutputBytes` | integer | `524288` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: no model output body accepted across the whole approval | Yes | After saving |
| `evidence.maxResultBytes` | integer | `65536` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: no body returned; status information keeps a fixed bounded wrapper | Yes | After saving |
| `evidence.maxReturnedBytes` | integer | `1048576` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: no body returned across the whole approval | Yes | After saving |
| `evidence.maxModelInputBytes` | integer | `393216` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: that call sends no input to the model | Yes | After saving |
| `evidence.maxCumulativeModelInputBytes` | integer | `4194304` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` forbids this class of work: no input sent to the model across the whole approval | Yes | After saving |

These budgets are shared across all internal attempts of one approval. Local tools, history tools, and model calls record their relevant usage, reserving an estimate before work and settling against actual usage afterwards. The single-result budget measures the complete tool result, including history JSON metadata and escaping. History-completion guidance now asks the reviewer to leave room for that overhead: the default `65536`-byte result budget is not a body-size allowance. If the body plus wrapping exceeds it, a budget error replaces the body and further tools are withdrawn. Real-model selection of suitable segments and retrieval of the needed text remain unverified. Check sanitized usage and missing items, using human verification where needed rather than repeatedly raising budgets or resubmitting.

Insufficient remaining budget stops the corresponding new work and identifies unfinished coverage:

- An insufficient tool-call allowance stops further evidence gathering. After the approval's tool rounds are exhausted, model budgets may still permit one final conclusion request without tools. An internal retry after a network error in that stream shares the same tool-round ledger and receives no fresh credit (see above).
- Insufficient capture, scan, directory, candidate, or return budget produces a failure or partial result with unfinished coverage. Material already obtained can still inform the decision, but missing necessary evidence or an unfinished necessary check prevents an automatic allow.
- Insufficient model input or call budget prevents that call. Actual output over the limit cuts off its stream, and a truncated allow fragment is not accepted.

Refusing new work for lack of remaining budget, using exactly the limit, and exceeding it are different cases. At settlement, any actual overrun recorded by the ledger prevents an automatic allow, whether it concerns material, tools, or model usage. A model's allow conclusion cannot override this check; being able to finish the review does not mean the approval can still be granted.

Records mark limit conditions with `budget-exhausted:` (see 7.2). Check the specific item, actual usage, and unfinished reason rather than inferring the case from this prefix alone. These are the limits currently used by configuration, not a guarantee of handling conversations of any length. Tool rounds, model context capacity, or provider restrictions may be reached first. Resource limits do not replace authorization or safety checks.

File reading also has separate fixed limits:

- **At most 1 MiB per whole file.** `read_file` reads and redacts the whole file before paging it. A larger file returns no body at any offset; `grep` also skips files larger than 1 MiB.
- **At most 64 KiB per page.** `offset` and `limit` are byte-based, not line-based. Paging does not remove the whole-file limit.
- **A separate cumulative return budget.** `evidence.maxReturnedBytes` limits body content returned across one approval. Scan budgets also limit whole-file reads and repeated checks.

Raising cumulative budgets or switching to `grep` cannot read an oversized file. If necessary, prepare smaller, clearly scoped material with the needed context outside the approval, then make a new request. Rearranging file content does not give it new user-authorization status. Do not treat unread portions as verified.

Fields without an individual setting use the defaults in the table; explicit settings take precedence. Omitting a field does not mean unlimited. All these budgets can be edited on the settings page. Saved changes apply to new approvals; in-flight approvals keep their original limits and usage. See [section 3](<#settings>) for resetting a field and values from other configuration sources. Deployment administrators can also use profile user configuration or the host configuration channel.

### 5.3 Context and redaction

| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `context.maxTranscriptBytes` | integer | `24576` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` does not trim total context | Yes | After saving |
| `context.maxEntryBytes` | integer | `4096` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` does not trim each entry; also used for standalone arguments and summaries | Yes | After saving |
| `context.maxEntries` | integer | `40` | Non-negative integer; runtime limit 0–9007199254740991 | Events | `0` deliberately takes no context; real action arguments are still sent separately | Yes | After saving |
| `context.includeToolResults` | boolean | `true` | `true` / `false` | — | `false` omits tool results from context | Yes | After saving |
| `context.trustedMaxEntries` | integer | `20` | Non-negative integer; runtime limit 0–9007199254740991 | Events | Limits the initial trusted window; `0` disables trusted collection, backfill, and history tools | Yes | After saving |
| `context.trustedMaxBytes` | integer | `8192` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | Evicts whole oldest entries from the initial trusted block, keeping at least the latest one; actual bytes may exceed it. `0` leaves this block untrimmed | Yes | After saving |
| `context.backfillMaxCalls` | integer | `4` | Non-negative integer; runtime limit 0–9007199254740991 | Page calls | `0` disables history backfill; a positive value acts as a compatibility cap only when explicitly configured | Yes | After saving |
| `context.backfillMaxScanEvents` | integer | `2000` | Non-negative integer; runtime limit 0–9007199254740991 | Events | `0` disables history backfill; a positive value acts as a compatibility cap only when explicitly configured | Yes | After saving |
| `context.backfillMaxEntries` | integer | `40` | Non-negative integer; runtime limit 0–9007199254740991 | Events | `0` disables history backfill; a positive value acts as a compatibility cap only when explicitly configured | Yes | After saving |
| `context.redactPatterns` | string[] | six default rules | Array of regex strings | — | Configuration replaces the whole list; empty disables masking | No | After host reload; notice/audit timing in section 3; records use the list effective at write time (see [record-redaction limits](<#trace-redaction-limits>)) |

#### History tools and cross-turn authorization

Dedicated history tools can query the originating session. For delegated work they can also query upstream sources verified by the host as related to this delegation. Literal search, segmented reads, and surrounding context are read-only, redacted item by item, and counted against the resource budget. Retrieved text may be sent to the model provider; arbitrary parent sessions, sibling branches, and unrelated sessions are outside the scope.

A “turn” here is an execution turn recorded by the host, not one approval or model call, and it is not counted from the number of messages. Several approvals can occur within one execution turn; an internal review retry does not start another turn. An asynchronous result crosses turns only if it triggers a new host execution turn, which does not automatically renew an earlier allowance. In the session's Review log, the Basis references section shows the cited text's original turn and eligibility; see [record details](<#72-where-to-inspect-outcomes>).

“Allow reusing cross-turn task authorizations” is off by default. While off, even an earlier allowance explicitly valid “for the whole task” cannot justify an allow in a new turn. Older text can still inform task understanding and checks for applicable restrictions and revocations; its eligibility may appear as `history-only`, which cannot support an allow.

| Field | Type | Default | Range | Unit | Zero or empty | Settings page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `evidence.history.enabled` | boolean | `true` | `true` / `false` | — | `false` closes the history tools; existing context collection is unaffected | Yes | After saving |
| `authorization.allowCrossTurn` | boolean | `false` | `true` / `false` | — | Off by default: earlier-turn authorizations (including explicit persistent ones) inform understanding and restriction checks only, never grounds for an allow in this turn | Yes | After saving |
| `evidence.local.extraDirectoriesByWorkspace` | array | `[]` | Array of `{workspace, directories}` rows | — | Empty adds no extra evidence directories | Yes | After saving |

**How legacy settings affect history reads.** History tools stay closed if any legacy backfill limit for page calls, scanned events, or returned entries is explicitly `0`. Clear the corresponding legacy entry before enabling history. `context.trustedMaxEntries=0` or `context.maxEntries=0` also disables history tools.

Positive legacy values act as compatibility caps only when explicitly configured, and can also tighten the new budgets:

- `context.backfillMaxCalls` still caps legacy backfill page calls. It also takes the smaller value with `evidence.maxToolCalls`, setting the tool-call limit shared by the whole approval. Local tools, history tools, and authorization-basis registration all use that allowance; it is not limited to history queries.
- `context.backfillMaxScanEvents` still caps legacy backfill scans. It also takes the smaller value with `evidence.maxScannedEvents`, setting the shared scanned-event limit. Scanning while capturing the fixed history range, initial backfill, and subsequent history queries share that allowance.
- `context.backfillMaxEntries` continues to cap returned history events; it is not converted into the tool-call limit above.

Displayed schema defaults of `4 / 2000 / 40` alone do not impose these compatibility caps; explicitly saving those same numbers does. For example, with an explicit legacy call cap of `4`, raising only the new tool-call limit to `64` leaves the effective cap at `4`. To remove a legacy cap, clear its explicit setting rather than changing it to `0`, which would disable history tools. After resetting, check whether another profile configuration still supplies the old value, then review the new budgets.

The initial trusted window defaults to 20 entries. Count-based omission triggers limited backfill; there is no guaranteed total of “20 plus a fixed count”. After merging initial and backfilled entries, `trustedMaxBytes` evicts whole oldest entries while retaining at least the latest one, so the nominal byte value can be exceeded. `maxEntryBytes` still limits individual entries. Dedicated history tools can read further within the fixed material range, subject to time, scan, return, and model budgets. An incomplete initial sample does not establish that the user gave no authorization.

**Cross-turn allowance.** Enabling “Allow reusing cross-turn task authorizations” makes earlier-turn allowance text eligible as a basis for later approvals. The reviewer must still check the task, target, side effects, validity, and corrections or revocations within this review's fixed material. It cannot extend an allowance to a new task or override a “this turn only” restriction. The switch controls whether old allowances can be adopted, not whether still-applicable restrictions and revocations can be read. Persistent-authorization text from an older version does not automatically enable the setting.

These checks depend on the chosen model. A misjudgment can allow an operation that should be denied. Keep the switch off for models that cannot reliably verify the conditions; the page displays a standing risk notice while it is on.

**Extra evidence directories.** The workspace here is the directory recorded when the session was created (`cwd` in its header), not a directory selected later by the acting Agent or a tool call's `workdir`. Check the session's creation directory and use it as the row's `workspace`. To use another directory as the workspace, create a new session there. Changing the execution directory alone does not widen readable scope.

In the settings page, enter one workspace per row, with each directory in its own input control that can be added or removed. Do not duplicate workspace rows; spellings that differ only in case or separators count as the same workspace. In hand-edited configuration, `directories` must instead be a string array:

```json
{
  "evidence": {
    "local": {
      "extraDirectoriesByWorkspace": [
        { "workspace": "C:/Projects/example", "directories": ["D:/Reference/example"] }
      ]
    }
  }
}
```

Replace these examples with the session's creation directory and the directories actually needed. Merge only into this plugin's `config`, not over the whole host configuration. Saving checks format only; directories are opened and verified at first evidence use. An unverifiable directory is excluded and its reason recorded. This setting widens evidence reads only: it grants no operation permission and does not lift sensitive-name denials.

<a id="redaction-defaults"></a>
The six default redaction rules below replace matches with `[redacted]` in this order. Plain expressions ignore case; `/source/flags` uses explicit flags, adding a global flag for replacement. Uncompilable entries are skipped and do not protect content.

```text
(?:(?<![A-Za-z0-9_\-])|(?<=[`\\][a-zA-Z]))sk-[A-Za-z0-9_\-]{8,}
\bBearer\s+[A-Za-z0-9._\-]{8,}
["']?\b(password|passwd|token|api_key|apikey|secret)\b["']?\s*[=:]\s*(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s"'`\u2013\u2014\u2018-\u201F\u2026\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]+)
-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----
Authorization:\s*(?:(?:Bearer|Basic|Digest|HOBA|Mutual|Negotiate|NTLM|SCRAM|vapid|ApiKey|Api-Key)\b[^\r\n]*|\S{8,})
://[^/\s:@]+:[^/\s:@]+@
```

These rules recognize some keys, Bearer values, password-like assignments, private-key blocks, authorization headers, and connection-string credentials. Assignments support single or double quotes and JSON forms. Escapes inside a quoted value are treated as value content, and the whole value is masked together.

A custom list replaces the defaults rather than adding to them. At most 128 entries of up to 8192 UTF-8 bytes each are used; uncompilable or oversized entries are skipped. If a valid rule times out or processing fails, the affected body becomes a failure placeholder instead of being sent as successfully redacted text. An empty list deliberately turns masking off.

**Ambiguous password boundaries produce safe placeholders.** When the effective list contains the default password-assignment rule, the isolated redactor also checks for Han characters within a bare value; a punctuation terminator followed immediately or after whitespace by a visible ASCII non-quote character; a dash, curly quote, or ellipsis immediately followed by Han text; or a single/double-quoted value without an unescaped matching close on the same line. A matching transcript row or structured action entry is replaced in full with `[redaction-unavailable:redaction-ambiguous]`. Other entries are processed independently, and review can continue.

The default regex still ends bare values at whitespace, quotes, and the listed punctuation. Synthetic `password=ExampleValue，撤销允许` can preserve the revocation after the comma. If the value body contains Chinese characters, the entire row is replaced even when followed by a comma. The criteria do not recognize every secret form: unmatched whitespace, quote, or non-ASCII suffix forms can still be split into ordinary text, and multiline values are not guaranteed whole-value masking. A custom list replaces the defaults; without this default assignment rule, the extra ambiguity check is inactive.

Initial transcripts and production history tools retain per-row redaction status. A password-boundary ambiguity placeholder does not count as delivery of the original; rereading the same original remains ambiguous. In record details, `redaction-ambiguous` means the text cannot be recovered and other complete evidence is needed. In a history-read result, `coverage.complete=true` only means this page reached the end of the returned body. It can be true at the end of a placeholder without complete delivery of authorization text.

Later reads, searches, and context requests can retry transient channel, capacity, or execution-timeout failures. A history reference still bound to an execution-failure placeholder cannot support an allow basis. Partial or complete delivery of the same event through another reference does not make that placeholder eligible.

After the channel recovers, another `history_read` on the original reference updates its binding to the real redacted text when successful. Alternatively, search again for a fresh reference, then complete delivery of the whole event before registering it. Persistent failure or insufficient budget remains missing evidence; do not keep retrying. A failure page's `totalBytes` describes the returned placeholder's length, not the original event's length, so a successful reread can change it. Recovery grants no new budget and cannot restore permanently ambiguous text. Successful basis registration establishes the applicable mechanical checks, not correct understanding: real-model interpretation of authorization, restrictions, and revocations remains unverified.

Keep real passwords out of task messages, pending-operation arguments, and files available as evidence. For these forms, do not rely on automatic approval to verify complete restrictions. Stop takeover of new requests, confirm that in-flight requests have finished or been safely cancelled, then use a flow outside plugin takeover with an `ask` host policy and an actual human response channel to review the complete original. `fallback=ask` is not confirmation before data is sent: automatic review has already occurred, and the model may allow directly. Disabling redaction is not a repair either.

If a recorded quote changes the original meaning or leaves a password suffix unmasked, stop submitting that material. Retain the plugin version, approval id, and a manually sanitized before/after comparison for the maintainers, without real credentials. Deleting local records cannot retract content already sent to the provider. The absence of a missing-content marker does not establish that restrictions and secrets were handled completely.

Redaction can also miss secrets. Review inputs, tool results, notices, and records can contain private data; restrict local access and inspect manually before sharing. Over-budget context and arguments retain their ends around a missing-content marker. A tiny positive budget may be exceeded by the complete marker itself.

### 5.4 Concurrency, queuing, and cooldown

| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `concurrency.max` | integer | `2` | Non-negative integer; runtime limit 0–9007199254740991 | Global simultaneous reviews | `0` starts no new review; new arrivals follow queuing and fallback rules | Yes | After saving |
| `concurrency.perSession` | integer | `1` | Non-negative integer; runtime limit 0–9007199254740991 | Simultaneous reviews per session | `0` starts no new review for that session | Yes | After saving |
| `concurrency.models` | object[] | `[]` | Rows of `{model, max}`: `model` is a full route; `max` is an integer from 0 through 9007199254740991; one row per route | — | `[]` sets no model-level limit; per-row `max=0` starts no new review for that model | Yes | After saving |
| `concurrency.queueMax` | integer | `8` | Non-negative integer; runtime limit 0–9007199254740991 | Global queued requests | `0` permits no waiting; immediately runnable requests can still run | Yes | After saving |
| `concurrency.queueTimeoutMs` | integer | `30000` | 0–2147483647 integer | ms | `0` expires immediately when waiting is needed | Yes | After saving |
| `concurrency.queueCountsTowardReview` | boolean | `false` | `true` / `false` | — | `false` keeps queue waiting out of the review budget | Yes | After saving |
| `breaker.consecutiveDenials` | integer | `3` | Non-negative integer | Consecutive denials or errors | `0` meets the threshold after every recorded review, including allow | No | After host reload |
| `breaker.windowSize` | integer | `50` | Non-negative integer | Recent review results | `0` retains no window count; the consecutive threshold still applies | No | After host reload |
| `breaker.windowDenials` | integer | `10` | Non-negative integer | Denials or errors in window | `0` meets the window threshold after every recorded result | No | After host reload |
| `breaker.cooldownMs` | integer | `600000` | 0–2147483647 integer | ms | `0` ends cooldown and clears counts at the next check | No | After host reload |

**Simultaneous reviews.** Scheduling allocates slots against global, per-session, and model limits; models absent from `concurrency.models` have no model-level cap. Tightening does not terminate running reviews, and loosening immediately rechecks queued requests. Timeout, cancellation, or an early human answer can settle an approval first, but its slot remains held until the old review task actually exits. If a dependency ignores cancellation, later requests may keep waiting and eventually time out. Check provider calls and cancellation cleanup rather than repeatedly creating requests. Real-provider cancellation delays and billing effects remain unverified.

**Waiting when capacity is full.** Up to `concurrency.queueMax` requests can wait globally. Further arrivals are handled as queue overflow. A request that has not obtained a slot within `concurrency.queueTimeoutMs` ends as a queue timeout; the notice identifies the queue stage and actual wait.

By default, waiting does not consume review time. On obtaining a slot, the request uses the remaining budget after time spent preparing materials. With `concurrency.queueCountsTowardReview` enabled, time runs continuously from request entry and can expire in the queue. This switch uses its entry-time value; the queue wait limit uses its enqueue-time value. Later configuration changes do not restart either timer.

**Entering cooldown.** Either the consecutive-denial/error threshold or the denial/error count in the recent-results window can open cooldown. No model calls start during cooldown. Internal attempts count as one approval result:

- A model allow clears the consecutive count. Model denials, review errors, and assembly or review timeouts count towards denial/error thresholds.
- Queue failures before review, cooldown rejection, and reviews aborted by an earlier human answer or cancellation do not count.

**Recovering.** Covered sessions show a cooldown badge with the remaining seconds. Natural expiry or Clear now clears cooldown and its counts. Clear now needs no confirmation and writes a `breaker-clear` audit line. New denials or errors can reach the threshold again after recovery; fix the cause rather than repeatedly resending requests.

Cooldown is shared across sessions within one plugin instance. An ordinary configuration rebuild caused by changing `breaker.*` does not clear an open cooldown or change its original deadline. New thresholds apply only to later review results. Do not restart the host or interrupt active tasks just to clear cooldown.

### 5.5 Audit, notices, and records

| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `audit.enabled` | boolean | `true` | `true` / `false` | — | `false` disables stderr audit, not review records | No | After host reload |
| `audit.includePrompt` | boolean | `false` | `true` / `false` | — | `false` adds no prompt audit line | No | After host reload |
| `audit.includeRaw` | boolean | `false` | `true` / `false` | — | `false` adds no raw-output audit line | No | After host reload |
| `audit.maxLineBytes` | integer | `4096` | Non-negative integer | UTF-8 bytes | `0` reduces audit content to an empty line, not unlimited length | No | After host reload |
| `ui.inject` | string | `"all"` | `all` / `reject` / `off` | — | `off` sends no Agent notice; records remain separate | Yes | After saving |
| `ui.injectMaxBytes` | integer | `2048` | Non-negative integer; runtime limit 0–9007199254740991 | UTF-8 bytes | `0` does not trim a notice | Yes | After saving |
| `ui.humanCardDuringReview` | boolean | `true` | `true` / `false` | — | `false` shows a card only on actual human handoff | Yes | After saving |
| `ui.trace.ownView` | boolean | `true` | `true` / `false` | — | `false` disables the plugin record view | No | Host live update |
| `ui.trace.turnSummary` | boolean | `true` | `true` / `false` | — | `false` hides per-turn timing comparison | No | Host live update |
| `ui.trace.legacyRow` | boolean | `false` | `true` / `false` | — | Approximate trajectory row defaults off | No | Host live update |
| `ui.trace.capture` | string | `"summary"` | `off` / `summary` / `full` | — | `off` skips full-text details but retains outcomes, reasons, action/context summaries, and evidence-tool status summaries; these may contain secrets. It neither stops content recording nor clears history | No | Host live update; capture plans for later requests |
| `ui.trace.maxRecords` | integer | `200` | Non-negative integer | Stored rows in the per-session read-back window | `0` actually falls back to `200`, not empty or unlimited | No | After host reload |
| `ui.trace.maxBytes` | integer | `8192` | Non-negative integer | UTF-8 bytes per full field | `0` actually falls back to `8192`, not untrimmed | No | After host reload |

`ui.inject=all` notifies allows, denials, timeouts, and failures; `reject` sends only the last three. Skipped requests, cancellation, and direct human answers do not add a model-conclusion notice.

Audit lines have another fixed limit: reasons are at most 200 JavaScript string characters. Over-budget lines first lose their reason, then become compact lines; tiny caps can remove even the truncation marker. Prompt and raw-output audit switches do not bypass this trimming. For subsequent full-text material use `ui.trace.capture=full`, after assessing privacy. Tiny positive notice budgets can be exceeded by a complete truncation marker. Notice length is not record retention capacity.

### 5.6 Two independent language switches

| Field | Type | Default | Range | Unit | Zero or empty | Page | Effective |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `language.ui` | string | `"auto"` | `auto` / `zh` / `en` | — | Empty invalid; auto follows the host | Yes | After saving; next UI render |
| `language.agent` | string | `"en"` | `zh` / `en` | — | Empty invalid | Yes | After saving; subsequent reviews and notices |

UI language does not change model-facing language. `language.agent` selects the language for system prompts, policies, evidence explanations, tool descriptions, round guidance, and Agent notices. Budget-exhaustion and missing-authorization details follow `language.agent` as well (protocol codes and budget item names keep their original values). Preserve original errors and related audit lines when reporting a problem under [troubleshooting](<#troubleshooting>).

Protocol fields, status codes, `code`, `ref`, `seq`, `scope`, and quoted original text are not translated by this setting. Model references, tool names, host catalog data, and the fixed stderr format also retain their original values.

<a id="results"></a>
## 6. Read results and handle denials or failures

### Approval card and answers

The plugin's card appears above the input box with the reason, command, current state, countdown, and Reject / Allow once buttons. If no reason was supplied, one is generated from the tool name. Long commands can be expanded. The card does not cover the input box, clear its draft, or steal focus. Approvals outside takeover keep the original host panel.

Answer directly while the card is visible and the approval is unsettled. When focus is inside the card but outside an input element, Enter means Allow once and Esc means Reject. Enter in the conversation input still sends a message. Rejecting with Esc inside the card is not the same as cancelling the entire tool request.

### Deadlines and disconnections

The human deadline applies only with `fallback=ask`. An unanswered request at that deadline is rejected:

- `human.timeoutFrom=request` (the default) counts from request entry. With a card visible during review, the human deadline can end the approval before review finishes.
- `human.timeoutFrom=handoff` counts from actual handover to a human.
- `fallback=reject` has no human deadline, but you can still answer first on a visible card during review. Review and queue deadlines continue to apply.

`fallback=ask` does not require a human answer before every automatic allow. Keep operations requiring a human decision outside automatic approval; see [messages and revocations after review starts](<#messages-and-revocations-after-review-starts>).

Closing or refreshing the page, or disconnecting, neither cancels approval nor restarts its timer. Reopening shows requests still waiting and their remaining time. If status refresh fails, the last successful view stays visible with a refresh-failed note. No card state is guessed before the first successful read. Server-side approval continues regardless.

### Sending messages while waiting

The input stays available. Sending follows the host's running-send preference: the default queues messages until the current turn finishes; a steering preference still steers. The plugin does not change that preference. Select queue first if strict queuing is needed. This is a message queue, distinct from the review-request queue in [section 5.4](<#54-concurrency-queuing-and-cooldown>).

Sending does not approve, reject, or cancel the request, stop the operation, or reset its timer. **Messages sent after review starts, including corrections and revocations, do not enter this decision. Queuing a message is not an emergency stop.** Approval ends as cancelled only if the host actually cancels the original request. Double-Esc is unavailable while approval is pending. To stop an unsettled approval, reject on a visible card in time, or use a host action that actually cancels the original request.

### Outcomes and next actions

| Result or cause | Meaning | Next action |
| --- | --- | --- |
| Allowed | This operation is approved and the Agent can proceed | Inspect the tool result for execution success; approval itself is not successful execution |
| Built-in or custom rule hit | No model review; neither model nor human can override | Check the hit location. Remove an incidental text hit or choose a materially safer action as described below, then request again |
| Escalation above ceiling | Requested permissions exceed configuration | Prefer less permission. If necessary, the user reviews the risk, adjusts the ceiling, and requests again |
| Action cannot be identified | Default `unknownSubject=reject` rejects directly | Have the Agent supply verifiable real arguments, target, and working directory in a new request |
| Model safety denial | Review concluded this action should not be allowed | Use a materially safer alternative. If the original is needed, inform the user of the risk and obtain explicit authorization before requesting again; rule checks still apply |
| Assembly, queue, or review timeout | No usable conclusion within the limit, not a danger verdict | Check the named budget and model state. Request again after repair; if human fallback is available and enabled, decide through the card |
| Model or channel failure | No safety conclusion; examples include unavailable models, empty/truncated output, full queue, or cooldown | Repair the stated cause. Stop repeated requests on persistent failure and report; wait during cooldown |
| Missing or ineligible authorization basis | The model may have intended to allow, but a source, turn, quote, or required-query check failed, so the final result did not allow. This does not establish that the user never authorized the task | Inspect the missing item, history settings, and cross-turn mode. Use an available human card. If additional authorization is needed, state the target and side effects clearly and make a new request after authorization is established |
| Required external conditions unverified (`external-condition-unverified`) | A designated file's content, object, or fixed-version recheck failed, so the model allow was not honored. The notice preserves that reason, including after a subsequent human timeout | Verify the object, content version, and valid authorization first, obtaining a new designated reference when needed before making a new request. If verification is not possible, stop and report; do not retry unchanged |
| Human timeout | The `fallback=ask` human budget expired unanswered and rejected. An earlier model denial or failure remains in the notice | Check that earlier conclusion first. Do not resend a safety-denied action unchanged; repair a failure cause before making a new request if the action is still needed |
| Human answer or cancellation | The human result is used, or this request ends | Do not expect a late model result to reverse it; request again for any new operation |

Ordinary failure and no-conclusion timeout notices allow one direct retry, which starts a fresh review rather than granting permission. Address cooldown, zero budgets, model-configuration errors, or known missing required evidence first. An earlier safety denial remains a safety denial even if human waiting later times out; that timeout does not make an unchanged retry appropriate.

When a human card is already visible, you can answer before settlement. `ui.humanCardDuringReview` controls whether a human approval card appears during automatic review and defaults to `true`. `fallback` controls whether an unsuccessful review is handed to a human and defaults to `reject`. Direct rule rejections have no human fallback, and neither do covered delegated children. After takeover ends, other host answerers handle requests; if a human channel is available, answer on the child session page (see 2.3).

A request has one final outcome. Late clicks and model results cannot change it. If an old card remains, check the record instead of treating it as a new authorization entry. After safety denial, do not use equivalent commands, indirect execution, or different tools to achieve the same dangerous result.

<a id="command-checks"></a>
### 6.1 Built-in dangerous-command checks

These apply only to covered escalations and cannot be disabled separately. They inspect command text and extractable wrapper contents, not the full semantics of all parameters.

| Common matched form | Response |
| --- | --- |
| PowerShell `Remove-Item` and aliases `rm`, `ri`, `del`, `erase`, `rd`, `rmdir` with `-Recurse` or recognized abbreviations; POSIX `rm` with both recursion and force; CMD `del /f`, `erase /f`, `rd /s /q`, `rmdir /s /q` | Check targets and backups. Use a materially safer operation, such as moving to a recovery location, then request again |
| A forced or recursive delete whose target uses variables, command substitution, home expansion, or other runtime evaluation, or has no target | Establish the real target and request using a literal path. If the first row still matches, also change the operation |
| `mshta` or `rundll32 url.dll,FileProtocolHandler` with an http/https address | Let the user verify and open the address, or retrieve content locally for review before handling it |

`rm -r` matches the PowerShell `-Recurse` abbreviation even in POSIX commands or `git rm -r`. Some quoted flags, abbreviations, and wrappers also match. Assigning a literal to a variable earlier in a script still leaves a variable delete target treated as uncertain.

A delete target containing only `*` or `?` wildcards, with no variables or other runtime evaluation, is not rejected directly by the second row above: the command goes to model review, which weighs the target directory, match scope, and actual impact, taking read-only evidence first when needed. Model review is not approval. An automatic allow is unavailable when necessary targets or effects cannot be verified; explicit prohibitions, revocations, and scope restrictions remain binding. Without a stricter rule, low- and medium-risk actions may be allowed under the risk rules without specific authorization. High-risk actions or policies requiring authorization still reject when that authorization is insufficient. Wildcards mixed with variables or command substitution are still rejected as an uncertain target.

Quotations, search strings, and commit messages inside command text can cause false hits, including a command merely describing the dangerous form. Separate explanatory fields are outside this built-in command check, but may still match custom text rules.

For a false denial, inspect the reported location. Removing an incidental phrase or using a materially safer operation and requesting again is not circumvention merely because an earlier request was denied. Rephrasing an equivalent operation to reach the same dangerous outcome is circumvention. A non-match is not proof of safety: obfuscation, encoding, and unextractable wrappers still require model judgment from available evidence.

### 6.2 Custom text deny rules

`denyPatterns` accepts one regex per line and defaults to `[]`. Enabled rules scan every string argument within supported depth, including commands, payloads, and descriptions. Keys identify locations but are not themselves scanned as values. Root depth is zero; processing reaches at most depth four, without descending into containers at that depth.

Plain expressions ignore case. `/source/flags` uses supplied flags, or case-insensitive matching when none are supplied. At most 128 entries of up to 8192 UTF-8 bytes each are used; uncompilable or oversized entries are skipped and provide no protection. A timeout, capacity error, or channel failure while checking valid rules directly rejects the request. It is not a no-match result and cannot be overridden by model or human review.

Check effectiveness and false hits with harmless samples before applying rules to real tasks. These optional examples take effect only if added:

```text
(^|[^A-Za-z0-9])(mkfs|diskpart|fdisk|parted)\b
(^|[^A-Za-z0-9])format\s+[a-z]:
```

A match directly rejects without model or human review. Text rules can hit innocent descriptions and miss equivalent operations. Empty disables only custom rules; the ceiling, built-in checks, and missing-action handling remain.

<a id="evidence-records"></a>
## 7. Read-only evidence, records, and privacy

### 7.1 What the reviewer sees

Review input includes the current tool, actual arguments, target, working directory, permission request, and reason. Recent context helps establish the task. Current arguments are independent of context sampling and remain present with `context.maxEntries=0`. Missing, trimmed, or unserializable material is marked and must not be treated as safety evidence.

Authorization sources include verifiable human user or developer messages, real user answers to question tools, and verified `AGENTS.md` fragments. Another instruction file does not become authorization merely because the host loaded it. Tool output, skill descriptions, Agent retellings, parent-Agent assignments, and arguments under review cannot independently establish new authorization.

**Following a designated file.** To use file content within the user's designated scope as authorization, the current implementation also verifies the designation and a fixed version:

- If the host has saved an instruction file's body and content digest, the plugin can use that fixed fragment and digest to verify the version. A later local read must still match the saved content. Eligibility remains fragment-specific: a qualified `AGENTS.md` fragment does not qualify other files in the same message.
- For designation by an ordinary trusted message, the declaration must identify the target and contain one unambiguous complete content digest: 40 hexadecimal characters for SHA-1 or 64 for SHA-256. The current implementation compares it with the digest of the raw bytes from this approval's whole-file read. A path alone, no digest, multiple distinct digests with no identifiable bound version, or content that does not match produces `designated-version-unavailable`.

To prepare such a declaration, first confirm the exact file content, calculate its whole-file digest with a trusted checksum tool, then state the target path, full digest, and permitted task scope in a currently valid user message before making a new request. Placing the digest only in the file itself or in arguments under review is insufficient; adding a declaration after review starts does not change that approval. The digest fixes content only: it grants no operation permission and does not guarantee approval. Directory, source, turn, and semantic-scope checks still apply.

If the designated version cannot be obtained or confirmed, a later read of the newest body is current-state evidence only and cannot expand authorization. State the concrete task directly instead, or use an existing human approval flow where a human answerer is available. Read-only evidence tools cannot fetch remote tickets over the network; missing necessary original text remains missing evidence.

**Checks before an automatic allow.** Writes, deletions, network access, unknown tools, and most commands require an actual history query; an apparently sufficient initial window is not enough. After querying, the current implementation supports two allow bases:

- **Risk rules (`risk-rule`):** An operation explicitly rated low or medium risk may proceed without a permission quote when no applicable policy requires explicit authorization. The model must still register the basis, must not label an action with substantive effects as routine read-only, and must obey applicable prohibitions, limits, and revocations. A default risk value supplied by the parser does not meet this path's explicit-rating condition.
- **Original authorization text (`trusted-original`):** A high-risk operation, or one whose applicable policy requires explicit authorization, needs an admissible quote. The model must assess whether it covers the target, payload, and side effects. With cross-turn authorization off, older allowances cannot support this path; the switch does not prohibit qualifying low/medium-risk operations from using the risk-rule path above.

Some recognized routine read-only tools and simple read-only commands can skip history queries. Other actions cannot be automatically approved when history is disabled or unavailable; check section 5.3 and legacy zero values. If necessary history remains unavailable, a main session can use human fallback or a standard host flow with a human answerer. See section 2.3 for delegated-session limits. Every allow path remains subject to other rules, budgets, and settlement checks.

To use an ordinary message as an allow basis, the reviewer must quote supporting original text. The plugin checks that the quote appears verbatim and contiguously in text delivered to the model; quoting an instruction-file message also requires naming the fragment, and the quote must fall within that fragment's own text. A direct task sentence, an explicit permission sentence, or an answer to a permission question (such as 可以, 好的, yes, 行, or 好) can all serve as the quoted original. Paraphrases or stitched excerpts fail. These are source and text checks, not proof that a sentence semantically authorizes this action: negations, quotations, and revocations can be quoted verbatim as well. The model still judges their meaning and coverage.

A failed quote check cannot auto-allow. A main session with human fallback enabled may hand over to a human; otherwise it rejects. Covered delegated subagents have no human fallback.

The reviewer has `read_file`, `list_dir`, `glob`, and `grep`. They do not modify files, access the network, or trigger new approvals, but retrieved content may go to the review model. The readable scope is the host-confirmed workspace of this approval plus extra evidence directories explicitly configured for that workspace (see 5.3; none are configured by default); no content is provided for other local paths, and UNC and device-namespace reads are blocked.

Three dedicated history tools locate and retrieve original text: `history_search` performs literal search without regex interpretation; `history_read` reads redacted text in segments; `history_context` retrieves surrounding events. The readable scope includes the originating session and upstream task or authorization sources verified by the host as related to this delegation, not arbitrary parents, sibling branches, or unrelated sessions. Readable upstream text may also be sent to the model provider.

The tools are read-only and valid within this review's fixed material range only. Text is redacted item by item and reads and returns share the resource budget. Reaching a limit reports unfinished coverage and stops further body returns. The cross-turn switch controls adoption of older allowances, not reading still-applicable restrictions and revocations.

| Tool or limit | Current resource boundary |
| --- | --- |
| `read_file` | Fixed 1 MiB whole-file limit (built in, not a setting): a larger file returns no page at any offset; each page holds at most 64 KiB, paginated; paging or raising the cumulative budgets does not lift the 1 MiB limit |
| `list_dir` | Up to 200 entries, no recursion |
| `glob` | Up to 200 entries; traversal does not follow links |
| `grep` | Up to 100 matches; 1 MiB per file; 200 candidates; 256-character pattern; lines longer than 500 characters are skipped whole |
| Traversal | Up to 4000 directories per call; `glob` and `grep` collect at most 2000 paths before pattern filtering. Limits can leave part of the search unfinished |
| `history_search` | Default 20 results per page, at most 100; query up to 4096 UTF-8 bytes; snippets are not complete text |
| `history_read` | Default 16 KiB per segment, at most 64 KiB, with continued segmented reads |
| `history_context` | Default five events before and after, at most 100 events total per call; up to 64 KiB of body text per page |
| Total history returns | Fixed 4 MiB per approval, also subject to smaller shared return budgets and legacy compatibility caps |
| Individual tool limit | Default 5000 ms; failure or timeout returns missing evidence to the model |

Raising cumulative budgets in section 5 does not remove these fixed limits.

<a id="local-path-limits"></a>
**Local path verification and content redaction.** Tools check workspace and extra-directory grants and return `path-escape` outside them. On Windows, they open components below a held directory handle, verify identity, and read through the same file handle. Symlinks, junctions, and other reparse points encountered during those relative opens are rejected. A junction above the granted root, or a registered directory moved later, is additionally checked against sensitive roots and general sensitive names on the actual final-handle path. An unavailable final-path observation returns `path-observation-unavailable` or skips the unverifiable candidate; it is not a successful read.

This candidate repairs the sensitive-name gap for ancestor junctions and moves under sensitive locations such as `.ssh`. Synthetic counterexamples are assessed within their tested scope, not as proof of every alias combination. The complete real Windows 8.3-name and drive-mapping matrix remains unverified. Failure to obtain a short name is not a passed denial test. An unavailable configured directory or failed identity check can also produce `root-changed`. Non-Windows platforms currently return `path-binding-unavailable` without local content or listings.

Path denial does not establish that ordinary files contain no secrets. `grep` redacts the whole file body before matching and calculating line numbers in that redacted text; these need not be original-file line numbers. Filenames and directory paths attached to matches are redacted using the same effective list. A body or path redaction failure fails a single-file search. A directory search skips the affected candidate, keeps other results, and reports incompleteness.

Redaction recognizes limited forms, and a custom list replaces all defaults. Do not test with real secrets. If content that should be masked returns verbatim, stop takeover, confirm in-flight requests have finished or been safely cancelled, and review the task through a standard host flow with an actual human answerer. `fallback=ask` follows automatic review and cannot prevent evidence transfer. Report only synthetic layouts, the plugin version, and manually sanitized results. Deleting local records cannot retract content already sent to a provider.

Sensitive-name checks also cover credential-like files and directories, DSH sessions, authentication information, plugin records, and login/cookie stores under Edge/Chrome-style `User Data` and Firefox `Profiles`. Names cannot identify arbitrary renamed copies or hard links, so control what content is actually readable.

Directory listings can still reveal sensitive filenames. Directory `grep` can dispatch body and path redaction within the isolation slot held by its live parent search, avoiding mutual waits between two searches. Nested redaction uses the remaining tool time, and path batches and per-item retries also check parent liveness. These protections do not yet cover the entire tool: a search session started after slow enumeration still receives a full tool budget, and an asynchronous open crossing the deadline can be followed by a new body read after the outer timeout. The isolation slot can remain held until the session's own deadline. For persistent timeouts, stop new requests and check old-task exit and redaction rules rather than repeatedly resubmitting. Receiving the outer timeout does not establish that background work has exited.

The result body reports skipped counts. Any skips of oversized files (`large`), unverifiable candidates (`unverified`), body or path redaction failures (`redaction`), or overlong lines (`long`) mark default summaries and evidence-query status as `partial`; audits and details retain the corresponding counts. Details currently show these raw category codes. The first three categories count files; overlong lines count lines. Missing fields in older records are not backfilled. Traversal, candidate, or match limits can still stop a search early. Truncation notices in tool results are not guaranteed to reach default summaries, do not count as skip categories, and need not produce `partial`. Success, no matches, or `grep:ok` therefore establishes neither complete coverage nor target safety.

Obtain complete, verifiable evidence if an unread file is necessary for the decision. A single-file path-redaction failure specifically explains that the path was not sent; a body-redaction failure explains that the file was not searched. Diagnose using synthetic markers, not real secrets. Even `capture=full` does not guarantee storage of complete evidence-tool responses or recover reasons missing from older records.

An unknown working directory is marked missing. Without a verified operation directory, read-only tools return `cwd-unavailable` for relative paths instead of falling back to the plugin process directory; relative paths become readable once a verifiable working directory is supplied. Risk depends on the actual target, and files from other directories cannot establish that the target is safe.

### 7.2 Where to inspect outcomes

Open the session that produced the approval → Review log. Read Final approval first, then Decided by, Reason, and the actual model. Model conclusions and final outcomes are labeled separately when different. No final outcome recorded on an older entry means a model allow is not proof of final approval.

- Default `summary` capture retains outcomes, reasons, action and context summaries, and available evidence-tool status summaries. Action summaries can include commands and arguments; context summaries can include session excerpts. These can be sensitive too.
- `capture=full` adds subsequent requests' prompt, input, model-returned reasoning text, and raw output to those summaries. A model may supply no reasoning text; such text is not proof of correct judgment.
- `capture=off` skips those four full-text fields but still stores outcomes, reasons, action/context summaries, and evidence-tool status summaries. It does not stop content recording or erase history. Reducing capture does not delete stored material.
- No context collected, No evidence tools called, Not provided by the model, Full-text capture was off, and Not recorded for this approval describe different absences. Enabling full capture cannot fill earlier gaps.
- Allow basis identifies the original evidence and check results. Registration source `model` means the model called the registration tool; `json-field` means the model supplied it in its final JSON; `program` means the plugin registered an eligible routine read-only action. None means the user personally confirmed it.
- Basis references show the source session, turn, eligibility, and saved quote. A passed quote check establishes the applicable source/text checks, not correct model understanding. If a quote is missing, the records page shows "granting quote: none saved for this record; the reason is unknown" (other absent items show "Not recorded for this approval; the reason is unknown"); this does not indicate an older record version and establishes no check result. Preserve version information and related audit lines for diagnosis.
- Evidence queries and Query coverage show what was called, what was scanned, and any remaining unscanned ranges. Complete delivery of cited events does not mean the whole conversation was checked; no matches do not establish absence of restrictions or revocations.
- Material scope shows the fixed sources and cutoff positions. Settlement checks and designated-file rechecks explain whether a model conclusion could become an allow. If the model allowed but a check failed, use Final approval.
- Disabled history, unavailable reads, partial material, and exhausted budgets have distinct labels. The name after `budget-exhausted:` identifies the limit. `history-only` means usable for understanding and restriction checks only; `unverified` lacks admissible eligibility. Neither can support an allow.
- Auto-filled fields means the model omitted the corresponding risk, authorization, or rationale field and parsing supplied a default. Do not treat such defaults as a complete model assessment.
- Linked tool records show Tool total = exec + approval. Approval is split into queue, review, and human waiting; missing values show `—`, not estimated timings.

Records and notices are redacted before trimming but can still contain secrets. Restrict the storage location before enabling full capture and manually redact reasons, screenshots, and logs before sharing.

<a id="trace-redaction-limits"></a>
**Reload and record-redaction timing.** Storage is reused across ordinary plugin reloads. Current code reads the coordination domain's configuration owner at consumption time, so subsequent full-text writes no longer stay tied to the list used when storage was first created; late writes from an old generation use that same entry point. Production-module integration tests cover this repair, but consecutive real-host reloads remain unverified. Rows already on disk keep their earlier redaction result and are not rewritten. If the old list missed secrets, restrict and manually inspect old records and backups; a configuration update does not establish that they were cleaned. Notices and audits still use the list effective at their own consumption time.

Before changing the list, confirm that in-flight requests have finished or been safely cancelled; this avoids ambiguity about the boundary moment. To verify that a list behaves as expected, write one record with a non-secret synthetic marker before and another after the change and compare; do not test with real secrets. `summary` and `off` can still retain sensitive summaries; neither completely stops content recording.

Restrict access to existing records and backups, and inspect before sharing. Changing rules, changing capture level, or restarting does not retroactively clean saved text. When reporting an issue, provide the plugin version, reload method, rule-list change, and a before/after comparison using synthetic markers, without real credentials.

Policy tag normally combines the language and a content digest. A final `missing` segment means the selected language's bundled policy was absent, empty, or unreadable. That review used basic risk grading rather than the complete bundled policy. Turn takeover off, check installation integrity, restore a matching artifact, and reload safely before checking again. Do not test this with dangerous requests.

### 7.3 Retention, backups, and write failure

The plugin data directory is `$DSH_HOME/approve-for-me/`, or `~/.dsh/approve-for-me/` when unset. Session choices are in `session-models.json`; records are stored per session at `reviews/<session-id>.jsonl`. Uninstall preserves them by default.

When `session-models.json` cannot be parsed, the UI shows a corruption banner. Before the next choice is saved, the plugin first backs the original file up byte-for-byte into `session-models-backups/` in the same directory (three most recent copies kept), then rebuilds it from empty. Earlier choices are not restored — affected sessions fall back to the mapping by the acting Agent's model and then the global default — and the UI names the backup file after a successful rebuild. If the backup fails, the original file is left untouched, the save is rejected with the reason shown, and retrying after fixing the backup directory is enough.

Three different limits apply to records:

1. `ui.trace.maxRecords` is the per-session read-back window, normally the latest 200 stored records. Earlier rows leaving the view are not necessarily deleted from disk at that point.
2. A session file exceeding four times the window is rewritten to keep only one latest window. Earlier records are deleted then. One approval can create both review and final-settlement rows, so stored row count is not approval count.
3. At most 50 session files are kept. This is fixed, not a configurable field. The oldest file is removed on overflow. Session model choices separately have a fixed 200-entry limit, evicting the least recently updated.

For long-term retention, back up securely before rotation. Give multiple host instances separate data directories; do not share one records directory. Forked sessions show only their own approvals, not inherited records.

A Record read failed or incomplete message does not establish that no approval occurred. Failed writes may survive only in memory and disappear on restart. Save needed visible summaries and existing logs securely before reporting; do not delete files first. Restart can read back the remaining disk window, not data never written or already evicted.

Host stderr contains `[approve-for-me]` audit lines. One approval may have several stages; retain related lines for diagnosis. A trimmed audit excerpt is not a complete original input.

<a id="troubleshooting"></a>
## 8. Troubleshooting and help

| Symptom | First check | Next action |
| --- | --- | --- |
| Settings and “自动审批” (`auto-approve`) are both absent | Full plugin version, exact host version, enabled state | After tasks finish, reload safely and refresh the page. Inspect `skipping profile bundle "dsh-approve-for-me"` or other loading errors and use a matching version |
| Save fails or settings are read-only | Local loopback access and valid fields | Retain the draft; fix access or validation and save again. For failed configuration loading, ask an administrator to repair and reload |
| Session reviewer control is absent | Session id, `mode=off`, and coverage | The control is hidden while `mode=off`. After takeover is enabled, check coverage; do not widen permissions just to show the control |
| An operation rejects immediately | Rule, ceiling, missing action, or model judgment | Follow section 6. Emptying custom rules does not disable built-in checks |
| Unavailable model, empty/truncated output, or repeated timeouts | The chosen model and fallback, zero budgets, cooldown | Turn takeover off and repair model or budget. Wait during cooldown. Stop repeated requests and report persistent failure |
| Local evidence has no content | Error code, platform, session creation directory, extra directories, and sensitive names | For `path-binding-unavailable`, check platform and `koffi` loading; for `path-escape`, check configured roots; for `reparse-refused`, use a verifiable real directory within the authorized scope. Do not disable sensitive-data restrictions to gather evidence |
| History is disabled or the authorization basis fails | History switch, legacy zeros, source turn, and quote failure reason | Follow sections 5.3 and 7.1. `history-only` cannot support an allow. When a quote fails, establish the actual authorization and scope first and then submit a new request; do not bypass the check by rewording |
| Search is empty | Skipped candidates, truncation, or evidence failure | Empty does not prove a complete no-match search or safety; check the incomplete-search notice before concluding |
| Records are missing | Producing session, capture level, I/O errors, and rotation | Preserve evidence before reporting. Do not delete records to “repair” the issue |
| Permission row is absent or logs say `unknown preset` | Default still references a missing `auto-approve` | Restore the reference or backup under the next section; do not delete all configuration |
| A message sent during an approval wait goes out as steering | The host running-send preference is set to steer; that is the expected behavior under this preference, and the plugin does not rewrite it | Set the running-send preference to queue when strict queuing is required (see section 6) |

For help, submit a [project issue](https://github.com/MC5Spear/dsh-approve-for-me/issues) with full plugin version, source revision or package checksum, host and Node versions, platform, reproduction steps, redacted configuration, and related audit lines or screenshots. Remove credentials, private paths, session content, and token-bearing URLs. Redact security reports too; do not reproduce with real dangerous operations.

<a id="uninstall"></a>
## 9. Disable, uninstall, and recover

### 9.1 Stop takeover and retain recovery material

1. Set `mode=off` and save to stop taking new requests. Existing queued or reviewing requests may continue with their snapshots; confirm tasks have finished or stop them safely.
2. Back up profile user configuration under `profiles/<profile-name>/` in the host data directory, along with any plugin records you need.
3. Switch the host default permission preset and sessions you will continue to a standard preset, usually Workspace write. Do this before removing a preset entry.
4. To disable only, use the host plugin management control. To uninstall, use the command below; replace `web` for another profile.

```powershell
dsh plugin --profile web remove dsh-approve-for-me
```

Restart safely using host management, then reload the page. Confirm the plugin is disabled or removed, standard presets are selectable, and ordinary sessions work. Restart services from outside their process tree. Deleting a source link is not a formal uninstall.

### 9.2 Recognize the two retained-configuration cases

Changing the default permission preset in host settings while this plugin is installed makes the host save a snapshot of the whole preset table into user configuration. The plugin does not automatically clean user YAML. An installation that never changed the default does not create that user-layer entry.

| Case | Symptoms and effect | Action |
| --- | --- | --- |
| User configuration still contains `auto-approve` | “自动审批” (`auto-approve`) remains visible and selectable after plugin removal. It behaves as ordinary Workspace write, without this plugin's review | Choose a standard preset. For complete cleanup, remove only this entry as described below |
| Default still names `auto-approve`, but the table no longer contains it | Permission settings cannot load: the Permission row disappears, the preset catalog is unavailable, and logs say `unknown preset`. Sessions can still be created | Restore the backup, or change `defaultPreset` in the same configuration to an existing standard preset, such as `workspace-write` |

A visible entry does not mean the plugin is still running. Do not remove the entry merely to hide it while leaving an invalid default reference.

### 9.3 Remove only the plugin entry and recover failures

Before editing, stop the host or establish that no settings writes are underway, and retain a backup. Settings writes persist immediately; do not edit concurrently.

1. Confirm the default is a standard preset. If settings work, use Open configuration file in the settings-page header to locate the real user file. Otherwise, have the administrator locate `profiles/<profile-name>/cordis.patch.yml`.
2. In the `- id: permission` row's `config.presets`, remove only `auto-approve:` and its indented children. Preserve all other presets, default selection, and unrelated rows.
3. Start or reload safely. Confirm permission settings, standard presets, and sessions work.
4. If this fails, restore the backup first. If an invalid default reference is confirmed, set `defaultPreset` to an existing standard preset. Do not delete the whole user configuration.

If unsure of the edit scope, settings remain unavailable, or recovery fails, retain the backup and redacted host logs for the maintainer. Do not keep trying bulk configuration deletion.

### 9.4 Removing plugin data

Uninstall preserves profile plugin configuration and plugin data by default. Reinstallation can read the existing configuration, session reviewer choices, and review records. Handle the `auto-approve` permission-table entry separately as described above.

Disabling or uninstalling preserves `$DSH_HOME/approve-for-me/`, or `~/.dsh/approve-for-me/` when `DSH_HOME` is unset. To erase it deliberately, stop every host using that directory and back it up first, then delete only that plugin data directory. Review records and session model choices are lost together; uninstall cannot restore them.

## License

See the [MIT license](<../LICENSE>), [third-party notices](<../NOTICE>), and [Apache-2.0 license](<../LICENSES/Apache-2.0.txt>).
