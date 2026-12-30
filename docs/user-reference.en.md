# Auto approval user guide

[中文](<user-reference.md>) · [English home](<../README.en.md>) · [Changelog](<../CHANGELOG.en.md>) · [Known issues (Chinese)](<issues.md>)

This guide covers `dsh-approve-for-me` `1.0.1+dsh.0.4.0` (one package for both DSH Web `0.4.0-rc.1` and `0.4.0-rc.2`). Auto approval keeps the workspace sandbox in place while an independent model reviews each request for extra access; you can also opt in to visual auto approval so an image-capable model reviews computer actions against window screenshots.

[Install and try it](<#install>) · [Choose a reviewer](<#models>) · [All settings](<#configuration>) · [Visual auto approval](<#visual-approval>) · [Review and take over](<#results>) · [Review history](<#records>) · [Troubleshooting](<#troubleshooting>) · [Upgrade](<#migration>) · [Uninstall](<#uninstall>)

<a id="install"></a>
## Install and try it

Requires DSH `>=0.4.0-rc.1 <0.5.0` and Node.js `^24.22.3 || >=26.13.1`, with at least one working model configured in DSH. If you are upgrading from `0.2.x` or `0.3.0`, check the [upgrade steps](<#migration>) first.

Installing directly from GitHub via the release tag is recommended: on future updates, switching to the new tag updates cleanly in place, whereas reusing a branch name makes DSH report the plugin as already installed.

- **In the DSH interface:** Open **Plugins** → click **Add plugin**, paste the address below, install, and enable:

```text
github:MC5Spear/dsh-approve-for-me#v1.0.1
```

- **From the CLI** (using the `web` profile as an example):

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#v1.0.1
```

To track the default branch on a first install, or to build and install a local `.tgz` archive from source:

```powershell
# Track the default branch (for later updates, prefer a version tag)
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.4.0

# Pack and install a local .tgz from the source root
$archive = npm pack --ignore-scripts --silent --pack-destination $env:TEMP
if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
dsh plugin --profile web add --ignore-scripts --save-exact (Join-Path $env:TEMP $archive)
```

Reload or restart DSH as prompted and refresh the browser. Open **Auto approval** (shield icon) under **Plugins → Installed** to adjust its **Settings** (or open it directly from DSH’s settings sidebar).

<a id="permission-check"></a>
### Choose an access mode

1. Open **Core settings** and either choose a default review model or leave it blank to follow the execution model (see [what the reviewer receives](<#privacy>)).
2. Start a main conversation, click the current access mode below the input (such as **Workspace Write**), and select **Auto approval** (displayed as `自动审批` in the Chinese UI, `auto-approve`). A `✦` review model button appears beside it (showing a shortened model name on narrow screens).
3. Prepare an empty test directory outside the workspace and ask the assistant to create a test file there, requesting escalation if blocked by the sandbox. After approval, open **Review history** at the top of the conversation to inspect the decision and verify the file.

| Access mode | Who decides |
| --- | --- |
| This plugin’s **Auto approval** (`auto-approve`) | Keeps the workspace-write sandbox and reviews each escalation individually; when visual auto approval is enabled, reviews computer actions according to your chosen mode. |
| DSH **Auto review EXP** (`auto`) | Available after enabling DSH’s experimental **Auto authorization review**; DSH checks each tool call, runs approved calls with full access, and asks you about denied calls. This plugin stays out of the loop. |
| Read Only, Workspace Write, or Full access | Handled natively by DSH. Choose **Workspace Write** whenever you want to confirm every escalation yourself. |

The access mode dropdown in DSH `0.4.0-rc.1` and `0.4.0-rc.2` only assigns icons to built-in modes, so select **Auto approval** by name. While active, the plugin guides the main assistant and eligible local subagents to submit single-action escalation requests with a clear reason. Switching away from Auto approval hides the reviewer button, returns unfinished main-session escalations to DSH, and denies pending subagent requests under plugin review.

<a id="restore-preset"></a>
If **Auto approval** is missing from the access mode menu, confirm the plugin is enabled in the active profile. Whenever the mode is missing, an **Add Auto approval** button appears at the top of the settings page; clicking it restores the mode without changing your other modes or default choice.

<a id="models"></a>
## Choose a reviewer

Click `✦` in the main conversation’s chat bar to open the reviewer menu above the input. Pick a model under its provider or select a specific reasoning effort—changes save immediately for the current session. Click **Default** at the top of the menu to clear the session override. Delegated subagents inherit the main session’s reviewer choice and matching rules.

The plugin picks the first applicable reviewer in order (computer use then applies the [visual model policy](<#visual-approval>)):

1. The model and reasoning effort selected for the current main session;
2. The first rule under **Match reviewers to execution models** that exactly matches the main session’s execution model;
3. The **Default review model** in **Core settings**;
4. If the default is blank, a separate call to the main session’s execution model (billed separately as its own review request).

Session choices and matching rules carry their own effort (blank means Auto), while the last two use the default effort; double-check effort support after switching models. If the selected model or effort is unavailable, the request fails as a review error rather than silently falling back to a lower-priority provider.

<a id="configuration"></a>
## All 25 settings

Click any group heading to expand or collapse it. The floating bar at the bottom counts unsaved edits; click **Save settings** (or press `Ctrl+S` / `⌘S`) to apply immediately without restarting, or **Discard changes** to revert.

In-flight requests keep the reviewer, review time limit, fallback, and recording level active when they were submitted. The manual decision timer is locked in when a request reaches you—changing it later won’t reset a card already on screen, though each click to add time uses the latest saved increment. Lowering concurrency caps never aborts reviews already running.

Numeric fields take positive whole numbers; fields marked as allowing a blank save `null` for unlimited (`0` is invalid). Models are picked by display name in the UI and stored as `provider ID/model ID`.

### Core settings

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Enable auto approval `enabled` | `true` | Reviews requests in Auto approval mode when on; leaves everything to DSH when off. |
| Default review model `reviewer.model` | `""` | Blank follows the execution model, or pick a model from the DSH catalog. |
| Default reasoning effort `reviewer.effort` | `""` | Blank means Auto, or choose a supported effort level. |
| When AI doesn’t approve `fallback` | `"reject"` | `reject` denies immediately; `ask` lets you decide in the main session after a model denial, error, or timeout. |
| Manual decision time limit `manual.timeoutSec` | `300` | Shown when **Ask me** is selected (at least 1 second); leave blank or click **Remove limit** to wait indefinitely. |
| Time added per click `manual.extendSec` | `180` | Shown only when manual decisions have a time limit (at least 1 second); added on each click. |
| Review time limit `reviewer.timeoutSec` | `180` | At least 1 second (10+ seconds recommended); covers preparation, inspection, retries, and judgment, excluding queue and manual wait times. |

Selecting **Deny** hides both manual timer fields, and removing the time limit hides only **Time added per click**; valid edits remain preserved when fields are hidden so they restore cleanly if you switch back.

<a id="shared-drive-reads"></a>
### Scope and display

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Review card style `ui.cardStyle` | `"compact"` | `compact` shows a slim status bar; `expanded` opens full details immediately. |
| Review subagent requests `trigger.subagents` | `true` | Covers delegated subagents alongside the main session when on, or leaves them to DSH when off; unapproved subagent requests are always denied. |
| Allow read-only access to shared drives `reviewer.allowShareReads` | `false` | Skips UNC paths and recognized mapped network drives when off; allows read-only inspection when on. |
| Maximum access `allowEscalationTo` | `"danger-full-access"` | `danger-full-access` considers full-access escalations; `workspace-write` caps approvals at workspace writes and denies higher requests immediately. |

<a id="visual-approval"></a>
### Visual auto approval (CUA)

With DSH’s official Computer Use (CUA), you normally confirm app access and system keyboard/mouse permissions yourself. Before turning on model review, make sure your chosen provider may receive target window contents—**screenshots are not automatically redacted**, so hide sensitive information and try a harmless window first.

To enable it:

1. Enable Computer Use in DSH, switch the main session to **Auto approval**, and expand **Visual auto approval (CUA)** in plugin settings.
2. Check **Visual reviewer**: if **Batch** and **Per action** are disabled, your current reviewer is text-only—pick **Prefer visual model** or **If reviewer can’t see images** below and select an image-capable model.
3. Choose **Batch** or **Per action** and click **Save settings**. If you want to step in when the reviewer declines, set **When AI doesn’t approve** to **Ask me** in **Core settings**.

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Computer use approval `visual.mode` | `"session"` | One of `session` (DSH prompts), `batch`, or `per-action`. |
| Which model reviews computer use? `visual.modelPolicy` | `"follow"` | `follow` uses the current reviewer, `prefer` prefers a dedicated visual model, and `fallback` switches only when the reviewer lacks image input. |
| Visual review model `visual.model` | `""` | Used by the last two policies; leave blank to follow the current reviewer. |
| Visual review reasoning effort `visual.effort` | `"auto"` | Applies when the designated visual model is used; resets to `auto` when that model changes. |
| Analyze screenshots with Visual Weave `visual.borrowVisualWeave` | `false` | Shown only when a compatible Visual Weave plugin is installed; lets the reviewer run up to two rounds of cropping, zooming, color sampling, or contrast checks on the same screenshot. |

#### Choosing a review cadence

- **Session (default):** Leaves computer use permissions to DSH’s native prompts while this plugin continues reviewing sandbox escalations.
- **Batch (recommended):** For a script that inspects a window, clicks, types, and saves, the plugin reviews the whole script alongside a screenshot before the first state-changing action. Once approved, remaining steps in that same window run smoothly without extra prompts; switching to another window or starting a new script triggers a fresh review. The plugin also encourages the assistant to group related actions in one window into a single script.
- **Per action:** Reviews every click, keystroke, drag, or scroll individually—useful when every step needs verification, at higher latency and token cost.

#### Scope and practical notes

- **Session-only grants:** Both automatic modes work only in **Auto approval** mode. The plugin covers only DSH’s app access and system input prompts for the current session and never grants permanent access; you still confirm DSH’s first-use notice and ordinary questions yourself. Read-only window/control inspection and screenshots inside an authorized app need no separate review.
- **Windowless actions and mid-batch denials:** Launching or activating an app may have no target window yet, so the reviewer decides from your instructions and action parameters (attaching a recent screenshot only when exactly one window is known), and approving activation does not pre-approve later clicks. While a decision waits on you, the rest of the batch pauses; a final denial halts remaining computer actions except releasing held keys or mouse buttons.
- **Script timeouts and fast-changing screens:** Leave room for the first review in each new window when setting custom script timeouts (`timeoutMs`); extending or pausing the plugin’s manual card timer cannot extend DSH’s script timeout. Because screen changes during review do not restart approval, keep **Session** mode for video playback, animations, or timing-critical tasks.
- **Start a new session when turning it off:** Switching back to **Session**, changing access modes, or disabling the plugin does not revoke app or input permissions already granted to DSH for the current session—start a new session if you want fresh prompts.

#### Choosing a visual model

The chat bar keeps a single `✦` reviewer button. The plugin applies the [normal reviewer priority](<#models>) first, then applies the visual policy (including for windowless app/input authorization requests):

- **Use reviewer:** Keeps the current reviewer and effort.
- **Prefer visual model:** Overrides defaults and matching rules, except when you manually pick an image-capable reviewer in the chat bar.
- **If reviewer can’t see images:** Uses the current reviewer whenever its image input is enabled, otherwise switches to the designated visual model (model selection only—denials and errors still follow **When AI doesn’t approve**).

When Visual Weave is uninstalled or disabled, its toggle disappears automatically while built-in screenshots, annotations, and close-ups keep working.

### Concurrency and model rules

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Global review limit `concurrency.max` | `4` | At least 1, or blank for unlimited; caps simultaneous model reviews across all tasks. |
| Allow parallel reviews within a task `concurrency.allowParallelTask` | `false` | Off by default so each task reviews one request at a time; turning on enables experimental in-task parallelism. |
| Reviews per task `concurrency.perTaskMax` | `2` | At least 2; shown only when parallel reviews within a task are enabled. |
| Match reviewers to execution models `reviewer.modelRules` | `[]` | Maps an execution model `parent` to a review `model` and optional `effort` (one rule per execution model). |
| Review limits by model `concurrency.models` | `[]` | Caps concurrent reviews for a specific review `model` (at least 1); unlisted models have no individual cap. |

Under default serial mode, new main-session requests jump ahead of queued subagents on the same task without interrupting a review already running, while same-priority requests keep arrival order. A card waiting for your decision releases global and model slots while keeping its per-task slot. Keep reviews serial when multiple operations touch the same file.

### Records, language and notifications

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Interface and review language `ui.language` | `"auto"` | `auto` follows DSH, `zh` Chinese, `en` English for plugin content and rationales; navigation labels follow DSH. |
| Notify the assistant `notify` | `"all"` | `all` reports approvals and denials, `reject` reports only denials and errors, `off` disables extra notices. |
| Record detail `records.capture` | `"summary"` | `off` (Basic), `summary` (Summary), or `full` (Full details); all three save records. |
| Completed sessions to keep `records.keepSessions` | `null` | At least 1, or blank to disable automatic cleanup; back up important history before setting a cap. |

<a id="results"></a>
## Review a request and take over

**Once approved, an action can run immediately.** Review models can still make mistakes—switch back to **Workspace Write** (or keep **Session** mode for computer use) whenever you must approve actions yourself. **Ask me** only prompts you when the reviewer does not approve.

- **Queued or under review:** The bar above the input shows queue position or the reviewer and remaining time, displaying the request reason first when collapsed. In the main session, click **View / Take over** to inspect the command, working directory, and arguments, and approve or reject early while the background review continues.
- **Changed your mind mid-review?** Send a follow-up message in the main conversation, or edit/clear your `/goal`. The plugin cancels the in-flight review and restarts it with your updated instructions within the original deadline (up to 3 restarts before denying or handing over). Cards already awaiting your decision stay open.
- **Yellow manual decision card:** Explains why the model did not approve along with any suggested next step. With focus on the card itself, press `Enter` to grant the scope shown on the button or `Esc` to reject (when focus is on a collapsible section like **Additional execution options**, `Enter` toggles it).
- **Computer use handoff:** The button states the exact scope—**Allow for this session** (app/input), **Allow this batch** (current script in this window), or **Allow once** (single action). When images are present, switch among **Annotated**, **Original**, and **Close-up** and click thumbnails to enlarge them; these temporary previews work at every recording level and expire once you decide.
- **Countdown, extensions, and pause:** The timer defaults to 5 minutes and keeps counting until it expires (auto-denying as **Manual decision timed out**). Click **+3 min** (labeled with your configured increment) as many times as needed, or click **Pause** and later **Resume**; with no time limit, timer buttons are hidden and you can decide anytime.
- **Subagent requests:** When the main session uses Auto approval with subagent review enabled, active local subagents with workspace write access also show **Auto approval** in their chat bar, while read-only subagents stay read-only. You can track progress from the main session but cannot take over; unapproved subagent requests are denied immediately and reported to both the subagent and its direct parent when notifications are enabled.
- **Denial notices and transient retries:** Denials normally share the reason and suggested next step with the assistant; manual timeouts include both the timeout notice and the earlier review rationale, whereas clicking **Reject** reports only your decision. For temporary rate limits (HTTP 429), HTTP 5xx errors, dropped connections, empty replies, or incomplete streams, each approval gets up to 2 automatic retries in total (default delays of 1.5 s and 3 s, honoring provider retry delays on 429). Quota exhaustion, other 4xx errors, timeouts, and visual errors such as stale screenshots are never retried.

<a id="safety"></a>
### Safety rules for sandbox escalation

The following high-risk patterns are blocked before any model call with a red notice and rewrite suggestion, and cannot be overridden manually; requests above **Maximum access** are likewise denied upfront.

| Rule | What triggers it | Safer approach |
| --- | --- | --- |
| H1 | Forced recursive deletion targeting a root, home, or critical system directory | List targets first and delete only a verified project subdirectory. |
| H2 | PowerShell deletes via read-only `$HOME` / `$PSHOME` after an assignment attempt, or force-deletes those directories directly | Use an ordinary variable (e.g. `$targetDir`), verify the path, and pass `-LiteralPath`. |
| H3 | Opening remote content directly with `mshta` or `rundll32` (`url.dll,FileProtocolHandler`) | Download to the workspace, inspect source and contents, then request execution. |

**Windows sandbox permission repairs:** When a Windows access control list (ACL) blocks the workspace sandbox, a repair script supplied by DSH or an installed plugin whose write changes stay strictly within the current workspace and include backup/rollback is treated as an implicitly authorized setup step; scripts from untrusted sources, with broader scope (such as parent or system directories), or against your explicit restrictions are still denied.

<a id="privacy"></a>
## What the reviewer receives

- **Initial review payload:** The proposed command or arguments, request reason, requested access, and working directory, plus your main-session instructions, corrections, formal Q&A, project guidance, and `/goal` objectives/restrictions (including goal-panel edits). Subagent reviews also include direct parent assignments, though delegation can never expand your authorization, and model-created goals or automatic continuation prompts cannot authorize actions on your behalf.
- **Computer use and screenshot freshness:** Visual reviews also include the script and window/control details, plus annotated and close-up views alongside the original when a target can be located (sent as per-request attachments without polluting chat history). A newer control tree or a window-modifying action invalidates older screenshots: standard control actions recapture automatically when missing, invalidated, or older than 15 seconds, whereas exact pixel-coordinate actions never silently recapture in the background and instead ask the assistant for a fresh screenshot whenever the frame is missing or stale.
- **On-demand history and long conversations:** Assistant replies, past tool outputs, and other subagents’ progress reports stay in conversation history by default and are inspected read-only only when needed. When a very long session’s user instructions and goals exceed the context budget, the plugin keeps your original objective and latest instructions verbatim while summarizing intermediate turns in batches (preserving authorization changes in order), and the reviewer can still look up originals if needed. Whenever your scope changes mid-task, sending a short new message stating what may change and what must stay untouched is the clearest signal.
- **Read-only file inspection:** The reviewer can list directories, read text, and search strings across files readable by the DSH process. It skips symbolic links and, by default, UNC paths and recognized mapped network drives (some mount types may still appear local, so confirm your provider may receive shared data before turning share reads on). Local record redaction does not alter what is sent to the model.

<a id="records"></a>
## Read and keep review history

Open **Review history** at the top of the main conversation (or under **…** on narrow screens). **All**, **Rejections and errors**, and **Manual only** show matching counts (manual rejections count under both of the last two). Entries appear newest first in pages of 30, with a **Subagent** badge for delegated requests.

Expanding an entry shows the final decision and source upfront (for manual handoffs, the top reason explains why the model withheld approval, while the outcome reflects your click or timeout). Non-command actions such as file writes surface the target path first; **Copy** copies the command or argument summary—double-check for redactions or truncation before reusing it.

- **Basic:** Outcome, action summary, model, timing, and token usage.
- **Summary (default):** Adds full requested action, rationale, advice, risk/authorization labels, inspection tool list, and visual screenshot source/staleness metadata.
- **Full details:** Also stores reasoning, model input, system prompt, raw reply (up to 64 KiB per field), and visual screenshot previews (showing **No screenshot was attached to this review.** when none was used). Changing the capture level does not backfill older entries or affect what the reviewer sees.

To diagnose a failure or check whether Visual Weave tools were offered and used, expand **Technical and audit IDs** under **Summary** or **Full details** to see the failing stage, HTTP status, redacted short error, and tool list.

Total input already includes cache reads and writes, so the total equals total input plus output (summed across investigation/retry calls; safety-rule blocks use 0 model calls). History and session model picks are stored under `$DSH_HOME/plugins/dsh-approve-for-me/` (default `~/.dsh/plugins/dsh-approve-for-me/`). Common API keys, bearer tokens, and private keys are masked before saving, though you should still inspect records before sharing them.

<a id="known-issues"></a>
<a id="troubleshooting"></a>
## Troubleshooting

| Symptom | What to check |
| --- | --- |
| **Updating via branch name says “already installed”** | Install with the new release tag instead (for example `github:MC5Spear/dsh-approve-for-me#v1.0.1`) to update in place. |
| **Missing Auto approval or `✦` button** | Verify the plugin is enabled in this profile and the main session uses `auto-approve` (official `auto` is handled by DSH). If the mode is missing, click **Add Auto approval** at the top of plugin settings (see [restore access mode](<#restore-preset>)). |
| **Saving settings reports an override** | An `approve-for-me` block in a startup `--patch` or global patch overrides web settings. Back up the patch, remove that block, reload DSH, and save again. |
| **Settings marked invalid or read-only** | Check the `approve-for-me` entry values and write permissions in the active profile, then reopen settings. |
| **Batch / Per action disabled, or reviewer can’t see images** | Check whether **Image input** is enabled for the chosen model in DSH. The plugin checks that flag without sending probe images; avoid enabling image input on text-only models. |
| **Missing `windowId` or no target screenshot** | If `windowId` is missing, ask the assistant to list app windows and retry with the window ID. If no screenshot is available, verify image support or ask the assistant to capture the target window first (the plugin will not substitute another window). |
| **Unavailable model or unsupported effort** | Check provider credentials and model availability in DSH, then verify session choice, matching rules, and default model; switch effort back to **Auto** to clear an invalid level. |

<a id="choice-recovery"></a>
**Recovering a damaged `session-models.json`:** If DSH logs a failure reading `session-models.json`, the plugin pauses takeover so data isn’t sent to the wrong provider. Stop instances using that directory, back up the file, and fix permissions or restore a backup; without a backup, rename the damaged file, restart DSH, verify your default model and rules, and reselect per-session models.

<a id="migration"></a>
## Upgrade from an earlier version

- **From `1.0.0` (or `0.4.0-alpha.*`):** Settings and records remain fully compatible—install the new release tag and restart as prompted.
- **From `0.2.x` or `0.3.0`:**
  1. Finish active tasks, switch sessions and the default access mode back to **Workspace Write**, and back up your profile and data directory (older builds may store data in `$DSH_HOME/approve-for-me/`).
  2. Note your old settings for reference (removed fields do not migrate automatically), [remove the old package](<#uninstall>), and clear leftover legacy plugin config while keeping other plugins intact.
  3. [Install this release](<#install>), reconfigure your default reviewer, access limit, fallback, and capture level, and verify with one harmless test file before resuming routine tasks.

<a id="uninstall"></a>
## Pause, uninstall and clean up

Switch the chat bar’s access mode to pause one session, or turn off **Enable auto approval** in **Core settings** and save to pause the whole profile.

1. Finish or cancel pending requests, switch sessions and the default mode back to a built-in access mode, and back up your profile and plugin data.
2. Disable the plugin in **Plugins**. To uninstall completely, stop the DSH instance and run `dsh plugin --profile web remove dsh-approve-for-me` on the same profile.
3. Inspect `$DSH_HOME/profiles/web/cordis.patch.yml`: remove any leftover `approve-for-me` entry, and once no session references it, remove any leftover `auto-approve` entry from `permission` → `config.presets` (leaving other modes and official `auto` untouched).
4. Restart and refresh to confirm built-in modes work; delete `$DSH_HOME/plugins/dsh-approve-for-me/` only when you no longer need saved history.
