# Auto approval user guide

[中文](<user-reference.md>) · [English home](<../README.en.md>) · [Changelog](<../CHANGELOG.en.md>) · [Known issues (Chinese)](<issues.md>)

This guide covers `1.0.0+dsh.0.4.0`, the first stable release of `dsh-approve-for-me`. Auto approval keeps the workspace sandbox in place. An independent reviewer checks individual requests to expand sandbox access. You can also opt in to visual review of computer actions using window screenshots. Even when you use the same model for execution and review, the review makes separate calls that may cost extra.

[Install and try it](<#install>) · [Choose a reviewer](<#models>) · [All settings](<#configuration>) · [Visual auto approval](<#visual-approval>) · [Review and take over](<#results>) · [Review history](<#records>) · [Troubleshooting](<#troubleshooting>) · [Upgrade](<#migration>) · [Uninstall](<#uninstall>)

<a id="install"></a>
## Install and try it

The same package supports DSH Web `0.4.0-rc.1` and `0.4.0-rc.2`. It requires DSH `>=0.4.0-rc.1 <0.5.0` and Node.js `^24.22.3 || >=26.13.1`. Set up a working model in DSH first. If you already have an older version, follow the [upgrade steps](<#migration>) before installing.

Installation changes the selected DSH profile and may download dependencies. The example uses `web`. Check that your account and `DSH_HOME` match the target instance, finish active tasks and back up the profile first.

To install from source, run this PowerShell command at the source root and confirm the version matches this guide before continuing.

```powershell
node -p "require('./package.json').version"
```

After confirming the version, build and install the package.

```powershell
$archive = npm pack --ignore-scripts --silent --pack-destination $env:TEMP
if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
dsh plugin --profile web add --ignore-scripts --save-exact (Join-Path $env:TEMP $archive)
```

Keep the archive and version information for reinstalls. Once the `adapt/dsh-0.4.0` branch is public on GitHub, you can also [install from that branch](<../README.en.md#install-web>). Check the version before installing, as the branch can change.

Reload or restart the target instance as directed by DSH and refresh the browser. In **Plugins**, open **Auto approval** with the shield icon. **Overview** explains what it does. Use **Settings** to configure it, or open **Auto approval** in DSH settings.

<a id="permission-check"></a>
### Choose an access mode

1. Check [what the reviewer receives](<#privacy>). In **Core settings**, choose a suitable model or keep the default.
2. In a main conversation, click the current access mode below the message box. Select **自动审批** (Auto approval, `auto-approve`). A ✦ review model button appears beside it. On narrow screens it can show a shortened model name.
3. Prepare an empty test directory outside the workspace. Give the assistant its absolute path and explicitly authorize creating just one named file there. If DSH requests extra access, open **Review history** at the top of the conversation and check the result, then verify the file contents. This file operation won’t create a review if it needs no extra access.

| Access mode | Who decides |
| --- | --- |
| This plugin’s **自动审批** (Auto approval, `auto-approve`) | Keeps the workspace-write sandbox. Each escalation approval covers one action. Optional computer use reviews follow your selected mode. |
| DSH **Auto review** with the **EXP** badge (`auto`) | Available after enabling **Auto authorization review** (`dsh-experimental-auto-review`). DSH checks each tool call, using the main model by default or a separately selected model and effort. Approved calls run with full access. DSH asks you about denied calls. |
| Read Only, Workspace Write or Full access | DSH applies the selected mode’s own rules. |

The access mode menu in DSH `0.4.0-rc.1` and `0.4.0-rc.2` assigns icons only to built-in modes. Select **自动审批** by name. The plugin’s shield icon appears in the plugin list, on its details page and in the settings sidebar.

While Auto approval is active, the plugin tells the main assistant and eligible local subagents how to request extra access for a single action and explain why they need it. A sandbox startup or preparation error does not mean a request was denied. Even if a change to system permissions is denied, other necessary commands can still be reviewed separately. Assistants must respect explicit denials without retrying or working around them.

Leaving Auto approval hides the review model button. DSH handles unfinished sandbox escalations from the main session. Pending subagent escalations under plugin review are denied. Switching modes cannot undo an action that already ran.

<a id="restore-preset"></a>
If the access mode is missing, confirm the plugin is enabled in this profile. **Add Auto approval** appears at the top of the settings page only when the mode is missing. It preserves your existing modes and default selection. If it fails, check the settings mentioned in the error. If there’s no specific reason, check that DSH can write its configuration, refresh and try again.

<a id="models"></a>
## Choose a reviewer

Click ✦ in the main conversation to open the menu above the chat bar. Select a model under its provider or click a reasoning effort for that model. The choice is saved immediately for this session. Select **Default** at the top to clear it. Delegated subagents inherit the main session’s selection and use its execution model for rule matching.

The first applicable choice wins. Computer use also follows the [visual model policy](<#visual-approval>).

1. The model and reasoning effort selected for the main session.
2. The first rule under **Match reviewers to execution models** that exactly matches the main session’s current execution model.
3. The default review model in **Core settings**.
4. The main session’s execution model if the default reviewer is blank.

Session choices and rules each carry their own effort. A blank effort means Auto. The last two choices use `reviewer.effort`. Auto leaves the effort to the selected model and provider. Available levels vary by model. Check the effort after switching models. An unavailable model or effort counts as a review failure. The plugin does not silently send the request to a lower-priority model.

<a id="configuration"></a>
## All 25 settings

Expand a section by clicking its heading. The bar at the bottom counts unsaved changes. Click **Save settings** or press Ctrl+S or ⌘S. **Saved and applied** means no restart is required. **Discard changes** restores the saved values. If a different window saved first, note your edits, discard the draft and reapply them to the latest settings.

Requests already submitted keep their reviewer, review time limit, fallback and recording level. The manual decision time limit applies when a request reaches you. Changing it won't reset a timer already on your screen. Each click to add time uses the latest saved increment.

Changing concurrency limits rechecks the queue. Reducing a limit does not interrupt reviews already running. Disabling review or switching modes ends plugin reviews that no longer apply.

Numeric fields take whole numbers. Only fields marked as allowing a blank accept `null` for unlimited. Zero is invalid. Pick models by name in the UI. Configuration values use `provider ID/model ID`.

### Core settings

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Enable auto approval `enabled` | `true` | `true` reviews in Auto approval mode. `false` leaves requests to DSH. |
| Default review model `reviewer.model` | `""` | Blank follows the execution model. Otherwise choose a model in the DSH catalog. |
| Default reasoning effort `reviewer.effort` | `""` | Blank means Auto. Otherwise select a supported effort ID. |
| When AI doesn’t approve `fallback` | `"reject"` | `reject` denies the request. `ask` lets you decide after a model denial, error or timeout in the main session. |
| Manual decision time limit `manual.timeoutSec` | `300` | Shown when you select **Ask me**. Enter at least 1 second, or leave blank or click **Remove limit** to wait indefinitely (`null`). |
| Time added per click `manual.extendSec` | `180` | Shown only when manual decisions have a time limit. Each click adds this many seconds, with a minimum of 1. |
| Review time limit `reviewer.timeoutSec` | `180` | At least 1 second. Allow at least 10 seconds if possible. Includes preparation, investigation, retries and the decision. Queue time and manual review are separate. |

Choosing **Deny** hides both timer settings. Removing the time limit hides only **Time added per click**. Hidden fields keep valid edits. Invalid entries revert to their last saved values so you can still save other changes.

<a id="shared-drive-reads"></a>
### Scope and display

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Review card style `ui.cardStyle` | `"compact"` | `compact` shows a status bar. `expanded` opens the details immediately. |
| Review subagent requests `trigger.subagents` | `true` | `true` includes delegated requests. `false` leaves them to DSH’s subagent policy. Requests the reviewer does not approve are denied without a manual prompt. |
| Allow read-only access to shared drives `reviewer.allowShareReads` | `false` | `false` skips UNC paths and recognized mapped network drives. `true` lets the reviewer inspect them. |
| Maximum access `allowEscalationTo` | `"danger-full-access"` | `danger-full-access` allows requests for full access to be considered. `workspace-write` limits approvals to workspace writes. Requests above the limit are denied immediately. |

<a id="visual-approval"></a>
### Visual auto approval (CUA)

With DSH’s official Computer Use (CUA) feature, you normally confirm app access and system keyboard and mouse permissions yourself. Before asking a model to review these permissions and actions, make sure its provider may receive the target window’s contents. **Screenshots are not automatically redacted.** Hide sensitive information and try a harmless task in a blank document first.

1. Enable Computer Use in DSH and select this plugin’s **自动审批** (Auto approval) in the main session. Expand **Visual auto approval (CUA)** in the plugin settings.
2. Check **Visual reviewer**. If **Batch** and **Per action** are unavailable, leave **Session** selected. Choose **Prefer visual model** or **If reviewer can’t see images** below, then pick a model that accepts images. Once you see **Image input on**, you can select either review mode.
3. Choose **Batch** or **Per action** and click **Save settings**. To decide when the reviewer doesn’t approve, set **When AI doesn’t approve** to **Ask me** in **Core settings** and save.

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Computer use approval `visual.mode` | `"session"` | Choose one of `session`, `batch` or `per-action`. |
| Which model reviews computer use? `visual.modelPolicy` | `"follow"` | `follow` uses the reviewer, `prefer` prefers a visual model, and `fallback` switches only if the reviewer lacks image input. |
| Visual review model `visual.model` | `""` | Available for the last two policies. Leave blank to use the current review model. |
| Visual review reasoning effort `visual.effort` | `"auto"` | `auto` or a supported effort ID. Applies when the designated visual model is used. Changing that model resets effort to Auto. |
| Analyze screenshots with Visual Weave `visual.borrowVisualWeave` | `false` | Shown only when Visual Weave provides a compatible image analysis service. With `true`, the reviewer can crop, zoom, sample colors or measure contrast for up to two rounds on the same screenshot. |

#### Choose how often to review

- **Session** leaves computer use to DSH’s own permission prompts. The plugin continues to review sandbox escalations.
- **Batch (recommended)**. Suppose a script examines a window, clicks a field, types and saves. Before the first action that changes state or sends input, the reviewer sees the whole script and a screenshot of that window. Approval covers subsequent actions in the same window within that script. A new window or a new script needs another review. The plugin encourages the assistant to group related actions in one window. A standalone action gets a single approval.
- **Per action** reviews each click, text entry, drag, scroll and similar action separately. It takes longer and uses more tokens. Reserve it for tasks that need step-by-step checks.

**Keep session-level approval if you need to confirm permissions yourself.** A model can misread your instructions. With manual fallback, you are only asked to decide when the model has not approved a request.

Both automatic modes require the plugin’s Auto approval access mode. The plugin handles only DSH’s app access and system input prompts and can grant access for the current session only. You still handle the first-use notice and ordinary questions. If you don’t acknowledge the notice within 30 seconds, DSH shows it again next time. Inspecting windows and controls or taking screenshots within an authorized app needs no separate review. Other tools in the script keep their own rules. **Maximum access** limits sandbox escalation independently of computer use. Visual approval does not expand sandbox access.

**Actions without a target window still need review.** When launching or activating an app, there might be no window yet, or several windows might be open. Launching an app can be reviewed without a screenshot. For activation, the plugin can include a recent screenshot for reference only when it knows of exactly one window for that app. Without a suitable screenshot, the reviewer considers your instructions and the proposed action. Approving activation doesn’t grant permission for later clicks or typing.

While you decide, further computer actions in the batch wait. A final denial stops the remaining computer actions except for releasing keys or mouse buttons already held down. Completed steps stay in effect. DSH’s subagent restrictions still apply. Subagent requests under review are denied without a manual prompt if they don’t pass.

**Screen changes and time limits.** Both modes add latency and model costs. In **Batch** mode, the plugin reminds the assistant to allow time for the first review in each new window when setting a script timeout (`timeoutMs`). Adding time or pausing affects only the plugin’s timer. A DSH script can still time out. Cancellation or a script timeout closes the related approval card. Check which steps ran before retrying. Screen changes during review don’t restart it. Keep **Session** for time-sensitive tasks such as animation or video calibration.

**Start a new session when you stop using visual review.** Switching back to **Session**, changing access modes or disabling the plugin leaves existing app and input permissions in effect for the current session.

#### Choose a model for computer use

The chat bar still has one ✦ reviewer button. The plugin applies the [usual selection order](<#models>) first, then the policy below. App and system input requests use the same policy even when there is no screenshot.

- **Use reviewer** keeps the current reviewer and its reasoning effort.
- **Prefer visual model** overrides the default and matching rules. An image-capable reviewer picked in the chat bar takes priority, with its own effort. If you pick a text-only reviewer there, the designated visual model handles computer use.
- **If reviewer can’t see images** keeps the current reviewer and effort whenever image input is enabled. Otherwise the designated visual model and effort apply. This policy only selects a model. A denial or failed request still follows **When AI doesn’t approve**.

If Visual Weave is absent or disabled, its switch is hidden. Basic screenshots, annotations and close-ups remain available.

### Concurrency and model rules

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Global review limit `concurrency.max` | `4` | At least 1, or blank. Limits simultaneous model reviews across tasks. |
| Allow parallel reviews within a task `concurrency.allowParallelTask` | `false` | `false` reviews one request at a time across the main session and its subagents. `true` enables experimental parallel reviews. |
| Reviews per task `concurrency.perTaskMax` | `2` | At least 2. Visible and effective only when parallel reviews within a task are enabled. |
| Match reviewers to execution models `reviewer.modelRules` | `[]` | Each rule specifies an execution model `parent`, reviewer `model` and optional `effort`. Set one rule per execution model. |
| Review limits by model `concurrency.models` | `[]` | Each entry specifies a review `model` and a `max` of at least 1. Models without an entry have no separate cap. |

Main-session requests go ahead of queued subagent requests for the same task. Reviews in progress continue. Requests of the same priority keep their arrival order, and other tasks keep their queue positions.

All three limits apply together. A request awaiting your decision keeps its place against the per-task limit but releases global and model capacity. Parallel reviews may approve the same operation twice or change the order of writes. Keep reviews serial for operations on the same file.

### Records, language and notifications

| Setting and key | Default | Values and behavior |
| --- | --- | --- |
| Interface and review language `ui.language` | `"auto"` | `auto` follows DSH, `zh` selects Chinese and `en` selects English for plugin content and review reasons. Navigation labels follow DSH. |
| Notify the assistant `notify` | `"all"` | `all` reports approvals and denials. `reject` reports only denials, including those due to errors. `off` disables extra plugin messages. |
| Record detail `records.capture` | `"summary"` | `off` for Basic, `summary` for Summary, `full` for Full details. All three [save records](<#records>). |
| Completed sessions to keep `records.keepSessions` | `null` | At least 1, or blank. Back up records you need before setting a limit. |

<a id="results"></a>
## Review a request and take over

**An approved action can run immediately.** If you need to confirm every escalation yourself, choose **Workspace Write** in DSH. **Ask me** only sends requests to you when the reviewer does not approve them.

- **Queued or under review.** The bar above the input shows the queue position or the reviewer and remaining time. During review, the collapsed bar shows the reason for the request, or the action summary if no reason was given. In the main session, select **View / Take over** to check the command, requested access, working directory and reason. Expand **Additional execution options** if present. Review continues while you read. You can reject the request or grant the access shown on the approval button before the review finishes.
- **Changed your mind during review?** Send your new instructions in the main conversation, or edit or clear the goal. The plugin interrupts the current review, groups changes made in quick succession and reviews the request again within the original time limit. It can restart up to three times. Another interruption leads to a denial or a manual decision, depending on your settings. A card already waiting for your decision stays open.
- **Your decision is needed.** The yellow card explains why the request was not approved and shows any suggested next step below the reason. For a sandbox escalation, click **Allow once** or **Reject**. With focus on the card itself, Enter grants the access shown on the button and Esc rejects. On **Additional execution options** or **Full arguments**, Enter only expands or collapses the details.
- **Computer use requests.** Check the reason, target window and action. Expand **Operation details** to inspect the script or arguments. Switch between **Annotated**, **Original** and **Close-up** when available. Click a thumbnail to enlarge it. These temporary previews work at every recording level and expire when you decide. **Allow for this session** grants app or system input access. **Allow this batch** covers the target window in the current script. **Allow once** covers a single action. If unsure, click **Reject**.
- **Need more time?** The timer starts at 5:00 by default. When it runs out, the request is denied and the record shows **Manual decision timed out**. Hovering, focusing the card or inspecting options leaves the timer running. Click **+3 min** as often as needed. The button shows your configured increment, such as **+90 s**.
- **Pause or wait indefinitely.** Click **Pause** to stop the timer. The card shows **Paused · Waiting** and disables the button for adding time. Click **Resume** to continue with the time left. With no time limit, the card shows **Waiting · No time limit** and hides the timer controls. You can decide in either state.
- **Subagent requests.** When the main session uses Auto approval and subagent review is on, subagents with workspace write access also show **自动审批** (Auto approval) as their access mode while active. Read-only subagents keep their read-only sandbox. You can follow a request in the main conversation but cannot take over. Unapproved requests are denied immediately. When denial notifications are enabled, the subagent and its direct parent receive the result.
- **Denial notifications.** By default, the assistant receives the reason and any suggested next step. If the manual timer expires, the notice explains the timeout and includes the earlier review reason and advice. If you click **Reject**, the notice only says that you rejected the action.
- **Review errors.** Each approval allows up to two retries in total for temporary rate limits (HTTP 429), HTTP 5xx errors, dropped connections, empty replies and incomplete streams. The default waits are 1.5 seconds and then 3 seconds. For rate limits, the provider’s retry delay takes precedence. Retries cannot extend the review deadline. Cancelling the task stops the review. Insufficient quota (even with HTTP 429), other HTTP 4xx errors, timeouts and visual errors such as stale screenshots do not trigger retries. A malformed decision gets one separate correction attempt.

<a id="safety"></a>
### Safety rules for sandbox escalation

The following common patterns are blocked before any model call. The red notice explains the risk and suggests a safer approach. These decisions cannot be overridden. Requests above **Maximum access** are also denied before a model call.

| Rule | What triggers it | Safer approach |
| --- | --- | --- |
| H1 | Forced recursive deletion targeting a root, home or critical system directory | List the targets first. Delete only a verified project subdirectory. |
| H2 | PowerShell deletes through read-only `$HOME` or `$PSHOME` after an assignment attempt, or targets these directories for forced recursive deletion | Use `$targetDir`, verify the resolved directory and pass it with `-LiteralPath`. |
| H3 | Opening remote content directly with `mshta` or `rundll32` and `url.dll,FileProtocolHandler` | Download to the workspace, verify the source and contents, then request execution. |

Other commands still require model judgment. A reviewer may misunderstand authorization, variable expansion or overwrite risks. Back up important files, isolate directories that must remain inaccessible and state exactly what may change and what must be preserved.

**Windows sandbox permission repairs.** If an access control list (ACL) prevents the sandbox from working, the reviewer should check the script’s origin and arguments, using read-only tools when needed. For a repair script supplied by DSH or an installed plugin, the reviewer should approve the repair as implicitly authorized when both conditions hold.

- Arguments such as `-AllowRoot` limit write access to the current workspace. Ancestor directories may receive only the traversal rights needed to reach it.
- The script provides backup and rollback and leaves unrelated files untouched. `-Out` may point to a dedicated backup directory outside the workspace.

The reviewer should deny repairs from untrusted sources, those with unclear or excessive scope, and those that overwrite unrelated data or conflict with your explicit instructions.

<a id="privacy"></a>
## What the reviewer receives

At the start of a review, the provider receives the command or arguments, reason, requested access and working directory, along with your instructions, corrections, questions and answers, and project guidance. For a subagent request, the reviewer also sees the task each subagent in the chain received from its direct parent. Your messages waiting in the main session’s inbox appear after the history and delegation instructions, just before the proposed action. Delegation cannot expand what you authorized.

**What if I started with just `/goal`?** The reviewer sees the goal and restrictions you entered through the command or the goal panel. Edits, clearing the goal and later corrections in chat appear in order. Subagent reviews also include the main session’s goal. Automatic reminders to continue and goals created or rewritten by the assistant’s tools cannot grant permission on your behalf.

**What about computer use?** The reviewer also receives action arguments, the enclosing script and relevant window or control details. When the target can be located, the original may be accompanied by an image with a point or red box and a close-up of small targets. App and system input permissions don’t require screenshots. The plugin sends review images as DSH attachments in the individual request and does not append them to chat history. Text redaction does not mask screenshots.

**When is a fresh screenshot needed?** A new control tree or a successful action that changes the window or sends input invalidates the previous screenshot. For window actions involving controls, normalized coordinates or relative movements, the plugin captures the same window again if the screenshot is missing, invalidated or more than 15 seconds old. Absolute pixel coordinates require a valid screenshot the assistant has seen, and the plugin never captures a replacement for that step because doing so could change the coordinate mapping. Elapsed time alone does not invalidate absolute coordinates. This avoids repeated captures during slow reasoning or queueing. If the screenshot is missing or a newer control tree or window action has invalidated it, the next batch or per-action review asks the assistant to capture the window again and check the target position before retrying.

**What stays in conversation history until needed?** The initial review omits assistant messages, previous tool calls and results, and messages from agents other than the direct parent. For example, a subagent’s progress report to the main session or a message between peers cannot grant permission on your behalf. The plugin asks the reviewer to decide directly when the command, target, effects and authorization are clear. When in doubt, the reviewer can look up these messages and tool results in read-only history.

**How are long conversations handled?** The plugin keeps your original goal and latest request verbatim. It summarizes the intervening exchanges in batches only if your instructions, answers and goal status updates together are estimated to exceed 55% of the review model’s context window. The model is asked to describe what you authorized, restricted or revoked in chronological order and keep the source ID (`session#seq`) of each key instruction so the reviewer can check the original with `read_history`. The model may need one more pass to combine the summaries. Calls share one review time limit and their costs add up. If the scope changes, send a new message spelling out what may change and what must be preserved.

**What can be left out?** The initial review uses up to 20% of the window for project instructions, delegation details, past denials and other supporting material. The reviewer can look up omitted records in conversation history. For very long entries, only the beginning and end are available. As space runs low, the plugin can shorten tool results and ask for a decision without further investigation. If the request is still too large, the plugin treats it as a review error.

**Which files can the reviewer read?** Read-only tools let it list directories, read text and search for literal strings, including in files outside the workspace that the DSH process can read. The tools skip symbolic links and, by default, recognized shared paths. Share detection does not cover every kind of mount. Before enabling shared reads, check that the provider may receive this material. Redaction of local records does not change what goes to the model.

<a id="records"></a>
## Read and keep review history

Open **Review history** at the top of the main conversation. On narrow screens, look in the menu for more conversation views. **All**, **Rejections and errors** and **Manual only** each show the total number of matching records in this session. A request you reject counts toward both of the last two filters. Click **Refresh** to retrieve new records. Results appear newest first in pages of 30. Use **Load more** for earlier entries. Delegated requests have a **Subagent** label.

Expand an entry and check the final decision and its source. For requests passed to you, the reason explains why the model did not approve. The final outcome reflects your decision or a manual timeout. Risk and authorization labels are model judgments.

A file write (`write`) has a title such as **Write notes.md**. If the record includes action details, check the target path and expand **Full arguments** to see the proposed contents. **Copy** copies the command when available, otherwise the arguments or summary. Check the directory, extra options and any redactions or truncation before reusing it.

- **Basic** keeps the outcome, action summary, IDs, model, timing and usage. The summary can still contain paths or commands.
- **Summary** also keeps the requested action, reason, advice, risk, authorization and tool counts. The record lists the tools the reviewer used. Visual reviews also show the screenshot source (`cache` for a cached image, `capture` for a fresh capture or `none` for no image) and, when available, the capture time, attachment ID, control tree snapshot ID and why a previous screenshot became stale.
- **Full details** also captures reasoning, model input, the system prompt and the raw response. Each populated field has its own expandable section, limited to 64 KiB per field. Changing the level does not backfill older entries.

For **Summary** and **Full details**, expand **Technical and audit IDs** to investigate a problem.

- If a review error or timeout caused the final denial, `fault` shows the stage, error code, HTTP status when available and a short redacted message. For example, HTTP 502 at the `review` stage points to an upstream error during the model request.
- In a visual review, `weaveToolsOffered: true` means the reviewer was offered Visual Weave tools. If neither `visual_crop` nor `visual_measure` appears in `toolNames`, it used neither tool. For `false`, check whether the review included an image, the service was available and the switch was on. Older records omit this field, so you cannot tell whether the tools were offered.

Expand a visual review recorded with **Full details** to see its screenshots or **No screenshot was attached to this review.** **Basic** and **Summary** keep only text about the screenshot, such as window details and whether an image was used. They have no preview. **The recording level affects history, not what goes to the reviewer.** DSH still stores attachments. Clearing plugin records does not delete the corresponding images from DSH.

Input includes cache reads and writes. The total uses the figure from DSH when available, otherwise input plus output. Calls are added together. For example, 5,311 input tokens including 3,072 cache reads, plus 367 output tokens, give a total of 5,678. Safety blocks use zero model calls.

Data lives in `$DSH_HOME/plugins/dsh-approve-for-me/`. If `DSH_HOME` is unset, the default root is `~/.dsh`. Session choices are in `session-models.json`. Each main session has one JSONL file under `records/`, including its subagent reviews. When a retention limit is set, the next write keeps the most recently modified completed sessions up to that limit and skips active sessions. Leaving the limit blank disables automatic cleanup.

The plugin masks common API keys, bearer credentials and private keys before writing records. Paths, project data and unrecognized secrets may remain. Restrict directory access and inspect material before sharing it. If a write fails, DSH logs a warning. The approval decision still stands.

<a id="known-issues"></a>
<a id="troubleshooting"></a>
## Troubleshooting

- **Missing reviewer button or history.** Confirm the plugin is enabled, the main session uses `auto-approve` and the action triggered an escalation or [visual review](<#visual-approval>). DSH manages official `auto` decisions. If the mode is missing, [add it from settings](<#restore-preset>).
- **Invalid or read-only settings.** Check the values and write permissions for the `approve-for-me` entry in the active profile. Invalid configuration pauses auto approval. Correct it and reopen settings.
- **DSH reports an override when you save.** An `approve-for-me` block in a startup `--patch` or global patch overrides the web settings. To manage settings in the web interface, back up the patch and remove only its `approve-for-me` block. Have DSH reload the configuration, then reopen settings, save and check the result.
- **Batch and Per action are unavailable, or the reviewer can’t see images.** Check the selected model’s image input setting in DSH. The plugin checks it for each review without sending test images. Marking a text-only model as image-capable can waste tokens and cause failures. If the model is unavailable or image input is disabled, **When AI doesn’t approve** applies. There is no automatic text-only approval.
- **The target window can’t be identified.** If the message says `windowId` is missing, ask the assistant to list the app’s windows, select the intended window and retry with its ID. Taking another screenshot alone won’t supply the missing argument.
- **No screenshot of the target window.** Selecting a visual reviewer does not ensure DSH can capture screenshots. Check the execution model’s image support or DSH’s screenshot target settings. Ask the assistant to capture the target window before acting on it. If the required screenshot is missing, the plugin denies the request or asks you, depending on your settings. It won’t substitute an image of a different window.
- **Unavailable model.** Check the provider, model and credentials in DSH first. Then check the session choice, matching rules and default model. Select Auto to clear an unsupported effort.

<a id="choice-recovery"></a>
If DSH logs a failure to read `session-models.json`, the plugin pauses. Stop instances using the directory and back up the file. Fix its read permissions or restore a valid copy. If no copy exists, rename the damaged file to preserve it, restart and reselect each session’s reviewer. Check the rules and default model before resuming so requests go to the intended provider.

<a id="migration"></a>
## Upgrade from an earlier version

1. Finish active tasks. Switch affected sessions and the default for new conversations to **Workspace Write**. Back up the active profile, installation package and runtime data. If the older version used `$DSH_HOME/approve-for-me/`, back it up separately.
2. For 0.2.x or 0.3.0, keep a copy of your old settings for reference. Retired fields are not migrated. [Remove the old package](<#uninstall>) and check for leftover plugin configuration. Preserve other plugins and custom access modes.
3. [Install this version](<#install>) on a compatible DSH host. Reconfigure the reviewer, access limit, fallback and record detail using the tables above. Try a harmless test file before resuming routine work. If visual review is unconfigured, DSH continues to handle computer use permissions for the session. To roll back, restore the matching host, old package and profile backup together.

<a id="uninstall"></a>
## Pause, uninstall and clean up

To pause a single session, change its access mode. To pause reviews for the profile, turn off **Enable auto approval** in **Core settings** and save.

1. Finish or cancel pending requests. Switch sessions using Auto approval and the default for new sessions to a standard access mode. Back up the profile and plugin data directory.
2. Disable the plugin in **Plugins**. To uninstall, stop the target instance and run `dsh plugin --profile web remove dsh-approve-for-me` under the same account and profile used for installation.
3. Check `$DSH_HOME/profiles/web/cordis.patch.yml`. If an unused `approve-for-me` entry remains, remove only that plugin entry. Remove a leftover `auto-approve` item from `config.presets` in the `permission` entry only after no session or default references it. Keep other modes and official `auto` intact.
4. Restart and refresh. Check that built-in access modes work. If loading fails, restore the backup and matching plugin version, then check references again. When you no longer need the records, stop instances sharing the data directory before deleting just this plugin’s data.
