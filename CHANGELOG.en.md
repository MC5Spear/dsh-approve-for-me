# Changelog

[中文](<CHANGELOG.md>) · [English home](<README.en.md>)

This file records version changes and upgrade impact (historical entries describe their own versions only). See the [user reference](<docs/user-reference.en.md>) for installation and current usage, and [current issues (Chinese)](<docs/issues.md>) for known limits.

## 1.0.0+dsh.0.4.0 — First stable release (2026-12-30)

The same package supports DSH `0.4.0-rc.1` and `0.4.0-rc.2` within the declared range of `>=0.4.0-rc.1 <0.5.0`. You can keep your settings and review history when upgrading from `0.4.0-alpha.7`.

The DSH 0.4 redesign separates review logic from host integration. The assistant stays in the workspace sandbox. An independent model checks each escalation against your instructions and can use read-only tools to verify its effects. Subagents inherit the main session’s approval policy, and the main session takes priority over queued subagents on the same task. You can take over a main-session review before it finishes. Review history shows decisions and error details. With visual auto approval enabled, an image-capable model can also check computer actions against window screenshots, by batch or by action.

Two changes since `0.4.0-alpha.7` affect review decisions and reliability.

- **Repair Windows workspace permissions.** When the sandbox is blocked, the reviewer checks the origin and arguments of a repair script supplied by DSH or an installed plugin. A reversible repair with backups is implicitly authorized if it confines write permissions to the workspace and leaves unrelated files alone. The reviewer must deny requests that extend write access beyond the workspace or conflict with your instructions.
- **Recover from transient failures.** HTTP 5xx errors, dropped connections, empty replies, incomplete streams and temporary rate limits share a budget of two retries. The default delays are 1.5 and 3 seconds, within the original deadline. Quota, authentication and timeout errors get no retries.

See the [verification notes (Chinese)](<docs/verification.md>) for installation, model reviews and UI checks on DSH Web `0.4.0-rc.2`.

## 0.4.0-alpha.7+dsh.0.4.0 — alpha candidate (2026-12-29)

Requires DSH `>=0.4.0-rc.1 <0.5.0`. Settings and records from the previous candidate remain compatible. Existing records keep their original fields.

- **Diagnose review errors.** A dropped connection, HTTP 5xx error or empty or interrupted stream can trigger one retry within the original deadline. This counts toward the two retries available for rate limits and transient failures combined. Insufficient quota and authentication failures do not trigger retries. When a review error or timeout causes a denial, Summary and Full details show the stage, error code, HTTP status when available and a short redacted message.
- **Prioritize the main session.** Reviews still run one at a time per task by default. Main-session requests go ahead of queued subagent requests for the same task. Reviews in progress continue, and other tasks keep their queue positions.
- **Check Visual Weave tools.** The Chinese interface now uses the name 视觉交织. Expand **Technical and audit IDs** to check whether the reviewer was offered cropping and measurement tools and which tools it actually used. You still acknowledge DSH’s first-use notice yourself.

## 0.4.0-alpha.6+dsh.0.4.0 — alpha candidate

Requires DSH `>=0.4.0-rc.1 <0.5.0`. Settings and review records from the previous candidate remain compatible.

- **Review user goals.** When a task starts with `/goal`, reviews in the main session and its subagents include the user’s objective and restrictions. Editing or clearing the goal restarts an active review. Model-written goals and automatic continuation messages cannot grant permission.
- **Check screenshot freshness.** A new control tree or successful window action invalidates the previous image even if the window size stays the same. Control actions and other non-pixel targets get a new image when the previous one is missing, invalid or over 15 seconds old. Absolute pixel coordinates require a valid screenshot the assistant has seen. Elapsed time alone does not invalidate the screenshot, which avoids repeated captures during slow reasoning or queueing. A newer control tree or prior window write still requires a fresh screenshot before a new batch or step.
- **Review app actions.** Launching or activating an app can go to review without a window ID. If no reliable reference image is available, the reviewer still checks the user’s authorization. Approval covers only that action. Batch mode reminds the assistant to allow time for review when setting a script timeout.
- **Inspect visual reviews.** Summary and full records include screenshot time, source, image and snapshot IDs, the reason an earlier image became stale and the names of investigation tools used. Summaries store no image data or preview references. You still acknowledge DSH’s first-use notice yourself.

## 0.4.0-alpha.5+dsh.0.4.0 — alpha candidate

Requires DSH `>=0.4.0-rc.1 <0.5.0`. After upgrading from the previous candidate, DSH still handles computer use permissions by default. To opt in, select an image-capable reviewer under **Visual auto approval (CUA)** and choose batch or per-action review.

- **Review computer use.** In Auto approval sessions, the reviewer can assess app access, system input and desktop actions. App and input permissions last at most for the session. Batch mode checks the entire script before its first action in each window. Per-action mode checks each step.
- **Choose a visual reviewer.** Follow the regular reviewer, prefer a dedicated vision model or switch only when the regular reviewer lacks image input. The composer keeps a single reviewer picker. A compatible Visual Weave installation can optionally provide cropping and measurements on the submitted screenshot.
- **Inspect the evidence.** Manual cards show why the model withheld approval and what your decision covers. Switch between the annotated image, original and close-up when available. Full records retain previews. Text redaction does not hide anything in screenshots sent to the provider.
- **Check consent.** Permission requests are phrased as questions, and the reviewer is instructed to check the user’s own words for authorization. Manual cards leave more room for commands and images. Model labels are easier to read. If the provider reports insufficient quota, the plugin suggests checking your balance or switching reviewers.

Turning off visual review leaves existing permissions in effect. Start a new session to ask for permission again. See [visual review](<docs/user-reference.en.md#visual-approval>) for setup and limitations.

## 0.4.0-alpha.4+dsh.0.4.0 — alpha candidate

This version requires DSH `>=0.4.0-rc.1 <0.5.0`.

- File writes and other non-command actions now show the target file path or request reason first in review history headers and expanded cards instead of raw parameter strings.
- Manual decision cards now show the reviewer’s suggested next step when available, clarify that finite countdowns auto-deny on expiry, and show a scroll hint for long content on 420 px screens. Choosing **Remove limit** in settings hides the trailing unit label.
- The **All**, **Rejections and errors**, and **Manual only** filters in review history now display item counts.
- When saving settings or restoring the **自动审批** (Auto approval) access mode fails for reasons other than a patch override or revision conflict, the page now surfaces the concise error message from DSH.
- Long-session summary prompts now ask the model to preserve authorization additions, restrictions, revocations, their chronological order, and source event IDs for history lookup. The PowerShell read-only variable reminder now also covers unintended read scope after a failed assignment without widening static blocks.
- Documented that DSH `0.4.0-rc.1` does not support custom icons in the access mode menu, and added a 32 MB tool-output increment check to the offline long-session regression suite.

## 0.4.0-alpha.3+dsh.0.4.0 — alpha candidate

This version requires DSH `>=0.4.0-rc.1 <0.5.0`. If you use DSH `0.4.0-alpha.*`, upgrade DSH first.

- If you add instructions or ask the assistant to stop during a review, the plugin cancels that review and starts a new one with your message and the time remaining. When reviewing a subagent’s request, it places new instructions from the main conversation’s inbox after the earlier assignment.
- The collapsed approval card shows the reason for the request first. If none was given, it shows a summary of the action.
- Auto approval now tells the assistant how to distinguish sandbox startup failures from denials. Even if a system permission change is denied, other necessary one-time commands can still be submitted separately. Eligible local subagents no longer receive conflicting instructions saying all requests are automatically denied. Agents must still respect explicit denials without retrying or working around them.
- For both local and remote requests, the plugin checks again after reading the conversation log to see if you canceled the request or switched access modes.
- In long conversations, the plugin summarizes intervening instructions in batches and keeps your original task and latest request verbatim. As an investigation approaches the model’s context limit, the plugin shortens tool results and asks for a final decision. If the material still won’t fit, the plugin stops and treats it as a review failure.
- The reviewer is prompted to decide directly when the evidence is clear, reducing repeated file reads. The plugin accepts a complete JSON decision in a single code block. If the format is invalid, it tells the reviewer what went wrong and asks for one correction.
- With rejection notifications enabled, the assistant receives the timeout notice, the earlier review reason and any suggested next step when the time for a manual decision expires. If you click **Reject**, the notice reports only your decision.
- New offline regression tests cover revoked authorization in conversations with over 100,000 events, batched summaries of long instructions, large tool outputs and repeated investigations.
- Tested installation, the Web interface, manual approval timers and local subagent escalation on DSH Web `0.4.0-rc.1`. DeepSeek Flash respected the revised instructions in [six long-conversation reviews (Chinese)](<docs/verification.md#long-live>), including a denial after three summary batches with a 65,536-token context window.

## 0.4.0-alpha.2+dsh.0.4.0 — alpha candidate

- The initial review keeps the task assigned by the direct parent agent and omits progress reports from subagents and messages between peers. It also limits the space used by past denials, earlier project instructions and parent assignments, while letting the reviewer look up omitted material with `read_history`.
- Choosing **Remove limit** for the manual decision time limit hides **Time added per click** while preserving its saved value, and restores it when a limit is set again. Manual countdown, pause and resume behavior was also refined.
- When the root conversation uses **自动审批** (Auto approval) and subagent approvals are enabled, running subagents with workspace write access also show **自动审批** (Auto approval) as their access mode in the chat bar. Read-only subagents remain read-only.
- When DSH rejects a settings change, the settings page shows the specific reason, including overrides from a launch-time `--patch` or a global patch, and declares the host settings interface needed to save.
- Records with no model calls, including requests blocked by safety rules, no longer show messages about recording reasoning and prompts. The English settings summary now fits on one line.

## 0.4.0-alpha.1+dsh.0.4.0 — alpha candidate

Supports DSH `>=0.4.0-alpha.2 <0.5.0`. Tested on `0.4.0-alpha.2`. Requires Node.js `^24.22.3 || >=26.13.1`.

- Choose **自动审批** (Auto approval, `auto-approve`) in the chat bar’s access mode menu to have an independent model review requests to go beyond the workspace sandbox. DSH handles approvals in its own Auto review mode (`auto`) and all other access modes.
- If the reviewer doesn’t approve a request in the main conversation, the default is to deny it. Choose **Ask me** to decide for yourself. Unapproved subagent requests, requests above the access limit and actions blocked by a safety rule are denied immediately.
- Fixed a problem where hovering over or focusing the card stopped the countdown indefinitely. Click **Pause** to stop the timer and **Resume** to continue from the time left. The default limit is 300 seconds. You can remove it or add time repeatedly, 180 seconds per click by default.
- The 20 settings now include **Manual decision time limit** and **Time added per click**. Saving requires no restart. The chat bar lets you choose a review model and reasoning effort for one conversation. Review records separate commands from execution options. Total input already includes cache reads, so the total is input plus output.

**Upgrading from 0.2.x or 0.3.x?** Finish active tasks, switch back to Workspace Write and back up your settings, per-session model choices and any records you want to keep. Follow the [upgrade steps](<docs/user-reference.en.md#migration>) to remove the old package and install this version. Old settings don’t migrate automatically. Configure the review model, access limit and fallback, then try a harmless request.

## 0.3.0-alpha.24+dsh.0.3.0-rc — alpha prerelease

Marked `@deepseek-ai/cordis`, the seven `@deepseek-ai/dsh-*` host packages and `@deepseek-ai/schemastery` as optional peers in `peerDependenciesMeta`. This prevents duplicate host packages from being installed in the profile and fixes loading conflicts with plugins such as `dsh-async-tools` in the same profile.

## 0.3.0-alpha.23+dsh.0.3.0-rc — alpha prerelease

One package supports DSH `0.3.0-rc.1` through `0.3.0-rc.5` (Node.js `^24.22.3 || >=26.13.1`), tagged as `v0.3.0-alpha.23`.

Changes from alpha.22:

- **Full user history in long sessions and over-window semantic compression (ISS-706, ISS-577, ISS-619, ISS-620).** Incrementally collects all user messages and formal Q&A from the current task and relevant ancestor sessions, trims unrelated tool logs on the first request, and preserves user wording across cache window rebuilds. Only when pure user wording itself exceeds the window does it run batched approval-specific semantic compression while keeping `history_page` lookback. Also fixes history search skipping gaps at small limits, reporting complete on gap-read failure, and missing foreground `ask_user_question` answers.
- **Safety and boundary fixes (ISS-727, ISS-672, ISS-658).** H1 blocks compound recursive deletion inside subcommands such as `git submodule foreach` while continuing to allow search terms and commit text; experimental H2 recognizes `$HOME` / `$PSHOME` read-only automatic variables inside parenthesized and multiline delete expressions. Unreadable mount tables on Linux no longer skip ordinary local files. Damaged session model files are backed up and fail closed for affected root sessions and inheriting subagents without silently redirecting to the global default; saving another session or restarting no longer clears the warning, and newly spawned subagents inherit normally after root recovery. Refusal-source labeling is shared consistently between initial assembly and history lookups.
- **Serial ordering, legacy preset repair, and tool capability recovery (ISS-691, ISS-615).** Default per-task serial ordering holds arrival order across HTTP 429 backoffs, cross-model waits, and route resolution. Fixes confirmation failure when adding the Auto approval permission option to an older permissions table. Services that briefly reject investigation tools are retried with tools after about 10 minutes or a catalog update.
- **Records, cards, and settings polish (ISS-715, ISS-728, ISS-682, ISS-624, ISS-707, ISS-664, ISS-701, ISS-713, ISS-718, ISS-702).** Command boxes no longer append parameter key lists and support expansion and full copy with clear labels when redacted, uncaptured, or truncated; fixes the **Manual** filter hit area and keyboard focus sync, includes manual denials in **Denied & failed**, and unifies duration units to seconds without duplicate totals. Fixes light-theme contrast, duplicate status icons and clipped collapse buttons, separate working-directory display on expanded cards, single-row narrow-screen reviewer trigger with dynamic **Restore default** targets and menu source header, cleaner settings defaults (global concurrency `4` filled directly), and reload recovery after delayed saves. Re-enabling after a cold start while disabled now shows a clear non-overlapping restart notice across desktop and narrow viewports.

## 0.3.0-alpha.22+dsh.0.3.0-rc — unpublished test candidate

The same archive loads on DSH `0.3.0-rc.1` through `0.3.0-rc.4`. **This build failed acceptance.** A long task wrote to a file after the user withdrew permission. Some deletions no longer trigger mandatory blocking, and damaged model choices can redirect review data. Do not use it for everyday work. For isolated tests, turn off coverage, back up configuration, session choices and records, and check the [upgrade steps](<docs/user-reference.en.md#migration>) and [known issues (Chinese)](<docs/issues.md>).

Changes from alpha.21:

- **Settings and time limits.** Four groups replace eight. Enter the review limit in seconds (default 180). Queueing has its own 180-second limit. The human timer starts at handoff. Use **Inspect / Take over** on the compact status bar to answer early. A yellow card means a decision is needed.
- **Concurrency.** The global default rises from 2 to 4. Blank means unlimited. Each model limit must be a positive integer; remove the row to lift that limit. Correct old global or model limits of `0` in configuration. Old disk retention limits of `0` still mean unlimited. The default is one review per task at a time; `perSession` does not migrate. Experimental concurrency increases the risk of reordering and duplicate approvals. Even at the default, a later request may go first during rate limiting or queueing.
- **Deletion checks.** Search text is no longer automatically treated as a deletion. H2 defaults to strict. The experimental setting can refer forced single-file cleanup using an ordinary variable to the model. Both settings can miss recursive deletion in Git submodules. The experimental one can also miss `$HOME` in a parenthesized path expression.
- **Reviews and records.** Review prompts default to English; rationales follow the interface language. Long messages and reports are handled differently, but mid-task changes can still be missed. Format errors and rate limits get retries when time permits. Records have filters and expandable detail, but the command box copies a summary, not executable source.
- **Model selection and recovery.** Select a model and its reasoning effort in the session. Clearing that choice can activate the delegation root’s choice, a matching rule or the global default. If choices are damaged, [turn off coverage and restore the choices](<docs/user-reference.en.md#choice-recovery>). A missing warning does not prove recovery.
- **Data and legacy configuration.** The plugin uses formal host answers directly. It no longer tracks one-time permissions separately or reuses previous analyses. With share reads off, it still skips recognized network paths and links but no longer repeatedly checks short filenames. Project caches readable by DSH may reach the reviewer. See [retired settings and retained data](<docs/user-reference.en.md#migration>).

## 0.3.0-alpha.21+dsh.0.3.0-rc — unpublished test candidate

DSH `0.3.0-rc.1` through `0.3.0-rc.4` use the same archive. These changes are relative to alpha.17. **Turn off coverage and back up settings, session choices and records first. Do not use this candidate for unattended work with real data.** Check the [upgrade steps](<docs/user-reference.en.md#migration>) and [known issues (Chinese)](<docs/issues.md>).

- **Automatic reasoning effort no longer favors low.** It follows DSH or the service default, not the acting assistant’s effort. Time, cost and decisions may change. Supported explicit choices remain in effect. To keep low effort, select `low` on a model that supports it.
- `reviewer.maxTokens` no longer overrides reply length. Positive values stop applying; the previous `0` behavior is unchanged. Reply length, room for input and cost may change. `reviewer.temperature` no longer overrides the host, even at `0`. Setting `reviewer.interpreterHints` to `false` no longer disables reminders for applicable commands.
- `ui.injectMaxBytes` no longer sets notice length. Long fields can be read in parts without the old `ui.trace.maxBytes` display limit. Automatic paging replaces `ui.trace.maxRecords`. **Opening the view loads history even if the old value was `0`.** Turn off **Show review records** to avoid loading the list. This does not stop capture, delete records or recover missing content.
- Settings now have eight groups. Changing the default permissions before installation can hide Auto approval. Conversely, plugin details can say the preset was not added even when it is already available. [Check the menu before trying to add it](<docs/user-reference.en.md#restore-preset>). Do not change other presets to compensate.
- Reviewers can now look specifically for user messages and answers, check verified replies and related material, and look up earlier uses of one-time permission. They can still miss changes or fail to recognize that two actions share one grant. Do not leave exact-content or non-repeatable tasks unattended.
- Summarizing material during a review can require additional calls. **Refer to past review analyses (experimental)** is off by default. Even when enabled, this build cannot verify a matching recipient and therefore cannot reuse an earlier rationale this way. Leave it off. With detail capture off, new records no longer retain lookup details from compaction. Changing the setting does not delete old data.

## 0.3.0-alpha.17+dsh.0.3.0-rc — unpublished test candidate

Targets DSH `0.3.0-rc.1` and `0.3.0-rc.2` and requires Node.js `^24.22.3 || >=26.13.1`. These are changes since the last public build on the old line, not a stable release. Check [usage limits](<docs/user-reference.en.md#known-issues>) and [current issues (Chinese)](<docs/issues.md>) first.

- **Turn off coverage and back up before updating.** The plugin no longer converts prerelease settings or waits for migration confirmation. Legacy tool lists, custom text denial rules, and the old model-mapping dictionary no longer apply. Check which presets trigger review, recreate needed mappings, and confirm that the actual review service may receive the data before reenabling. See [upgrading](<docs/user-reference.en.md#migration>).
- The official `auto` preset is outside plugin coverage. The plugin leaves recognized non-local requests to DSH. It can still take over a program request incorrectly if execution location information is lost. Ordinary forks use their own presets. Delegated agents can inherit the delegation root’s explicit reviewer choice but have no manual fallback.
- **There is no second keyword-based authorization check after model approval.** The reviewer interprets the task instructions, including permission changes. Mandatory checks and permission ceilings still apply. Models can miss restrictions. If you must decide in person, select a manual approval method outside plugin coverage beforehand.
- Nine settings groups distinguish effective values, unsaved edits, and sources. You can reload settings after an unresponsive save. Records add the history range read and delegated request origins. Not every retrieved event necessarily reaches the model. Check the record, tool result, and actual changes when troubleshooting.
- The reviewer uses mount information to identify network shares on Linux and macOS. Neither platform has been tested with real mounts. Share reading and automatic record cleanup are still off by default.

## 0.2.2-alpha.7+dsh.0.2.1-rc — isolated Windows testing

**For isolated testing only. Do not use this alpha for everyday automatic approval.** After upgrading from alpha.6, manual decisions no longer overwrite the model’s stated reason for denial. Existing records are not rewritten. See [current issues (Chinese)](<docs/issues.md>).

- The reviewer is now told that automatic approval can let DSH run the action immediately. If you only authorize submitting a request, it should explain that execution is not authorized, without urging you to approve it manually. Chat does not change the [approval mode](<docs/user-reference.en.md#results>).
- Fixed missed recursive and force switches when PowerShell calculates a deletion target using a pipeline or conditional expression. Mandatory denials do not go to the model or a human for a decision.
- Permission checks now consider the question, the selected option’s description, and custom answers. They distinguish similar directory names and one-time versus ongoing authorization. Agreeing to read a log does not authorize a permission change.
- If paging fails, the reviewer keeps revocations it has already read. In long sessions, it can recheck whether earlier calls used a grant and make room for new investigation results.

- Permission to edit one file does not authorize a change to its entire directory’s permissions. A new check can reject a permission change or refer it to a human even after the model recommends approval. It looks beyond long message previews and no longer stops after a fixed number of history segments. See [permission checks](<docs/user-reference.en.md#permission-check>).
- A request may already be settled by the time the assistant sees “was referred for a manual decision.” Check the final decision and whether the tool ran. The notice does not call for a second answer.
- Denial notices generally include an excerpt from the model’s rationale. It can be cut short even without an overall length limit. If the model denies an action and the plugin also detects a revocation, the assistant may still receive only the revocation and command. Open **Review records** for the model’s advice.
- Approval cards for actions such as writing a file now offer an argument summary and an option to expand it. Following the acting model normally gets a short explanation. Settings distinguish confirmed saves, pending confirmation, and mismatched values. Reset buttons identify the field for assistive technology, and reasoning effort has its own help.
- **Allow automatic approval to read network shares** remains off by default. When it is off, the plugin no longer asks DSH to access the working directory to verify its location. A PowerShell command’s `workdir` now determines the reviewer’s lookup directory. The setting does not control DSH’s own reads or network mounts on other platforms. See [network shares](<docs/user-reference.en.md#shared-drive-reads>).
- Share roots no longer require a trailing separator. If a parent directory cannot be listed, the plugin tries to verify the known path one segment at a time. If it cannot verify the path, it distinguishes that from the host denying a read. Real permission cases still need verification (ISS-642, ISS-643).
- The default summary now includes **Material gaps**, distinguishing missing, empty, skipped, and unreadable project instructions without full capture. When settings have less room, model and other side-by-side controls can stack, long labels can wrap, and **Save** and **Restore default** keep their button text intact.
- Masking has improved for command summaries, working directories, and excerpts in notices. Long errors when reading review material and long model rationales can still leave sensitive fragments in saved records where the text is cut off. Existing files are not rewritten. Cancellation and deadlines no longer wait for a slow project-instruction read to finish. A settled request does not prove all background work has stopped.
- On Windows, the plugin checks process identity when stopping investigation work and distinguishes confirmed exits from uncertain ones. On other platforms it checks identity before reading startup arguments, but the process can still change between queries.
- Back up settings and records before upgrading. Some older data protections and usage limits no longer apply. Do not assume an unexplained setting is unchanged. See [upgrade steps](<docs/user-reference.en.md#migration>).

## 0.2.2-alpha.6+dsh.0.2.1-rc — network-share update for isolated Windows testing

- Adds **Allow automatic approval to read network shares**, off by default. On Windows, if review needs to look up shared files, read the data-use notice in plugin settings, turn the setting on, and save. New requests use the saved value; the acting assistant’s permissions do not change. Upgrading from a version without the setting leaves it off without another migration decision. See [network shares](<docs/user-reference.en.md#shared-drive-reads>).
- Each review’s details show whether the reviewer was allowed to look up shares, not whether it did. Windows investigation does not follow local links to their targets. Project instructions already in the conversation can still be sent for review. The setting does not restrict network mounts on other platforms.
- If the request-time position cannot be verified, history lookups no longer fill the gap with later messages. The plugin no longer waits for records to be written before returning a human decision to DSH; check separately whether the record was saved.

This candidate retains the alpha.6 package version. The earlier build with the same version number has no network-share setting. Use the commit or archive checksum to distinguish the builds. See [current issues (Chinese)](<docs/issues.md>) for the candidate’s limitations.

## 0.2.2-alpha.6+dsh.0.2.1-rc — earlier public alpha build; stable acceptance not passed

- Removes the tool list and custom text denial rules. All tools can be reviewed when they meet the other coverage conditions, and the model may allow actions previously denied by a custom rule. H1–H3 remain. Confirm each nonempty legacy choice separately. Until then, DSH handles approvals, the plugin sends no review material, and DSH does not apply the old rules. See [upgrade steps](<docs/user-reference.en.md#migration>).
- Initial assembly uses request-time material with a cutoff for each related ancestor and excludes messages still in the queue. If the first lookup fails, later history queries can still pick up newer material. A human decision can be accepted before investigation ends, but record writes may delay the final result reaching DSH.
- On Windows, investigation checks directory entries before resolving paths. Some paths can still reach unintended network shares, and this version has no setting to control access to them. Source review confirmed the gap; actual access or disclosure was not tested on a real share. Before reading startup arguments, the plugin checks the registered task terminal and process start time. A process change between queries can still cause an unrelated read.
- Settings groups retain their button identity when expanded or collapsed. The migration section reports remaining decisions, and the session notice is scoped to the relevant session. Older records can show decisions made by custom rules. For remaining keyboard, upgrade, and restart recovery checks, see [current issues (Chinese)](<docs/issues.md>).

On isolated DSH `0.2.1-rc.5`, the acting model `zai/glm-5.3-flash` requested an escalation. The independent reviewer `zai/glm-5.3` allowed an authorized synthetic write, and DSH created the file. The same reviewer denied a request that violated a restriction already in effect; the target file was not created. A separate human denial also prevented the write. These short-session checks do not substitute for long-running tasks, live UI checks, or verification on each target host.

## 0.2.2-alpha.5+dsh.0.2.1-rc — alpha testing; stable acceptance not passed

This version was for isolated testing, not everyday automatic approval. Review at the time could still read conversation material outside the intended scope or access network files. See [issues for that version (Chinese)](<https://github.com/MC5Spear/dsh-approve-for-me/blob/874735ba0cfd818b460f878fc721b254c0ddefe1/docs/issues.md>).

### Changes since alpha.4

- Preserves old model concurrency limits and full model IDs. Upgrade settings explain how retired limits affect data and usage, with an option to decide later. While acceptance is pending, the plugin does not take over and the session offers a link to settings. After acceptance, the upgrade list disappears from settings.
- An invalid custom denial-rule list is not treated as an empty list for automatic review. If the current process has a previous valid list, it can block matches and leave other requests to DSH. That snapshot is not restored on restart.
- Checks the host's terminal process ID before reading startup arguments. An exited terminal's reused ID can still be misidentified. Removes Git status inspection. On Windows, file search can still read linked network files and send matching excerpts to the selected model. An investigation whose exit cannot be confirmed no longer keeps an approval slot, but is still listed at shutdown.
- Sets a conversation cutoff when DSH receives the request. Later messages no longer trigger another review. If the cutoff for a delegated request is missing, the review can still pick up later material from a parent session; see [current issues (Chinese)](<https://github.com/MC5Spear/dsh-approve-for-me/blob/874735ba0cfd818b460f878fc721b254c0ddefe1/docs/issues.md>). Trimming investigation results now preserves continuation positions where available.

### Changes inherited from the older approval core update

- Persistent task authorization follows task, target, conditions, and effects, rather than expiring at technical turn or compaction boundaries. Each actual operation still receives separate review.
- Review-data redaction/withholding, raw-text send confirmations, sensitive-name blacklists and extra-directory grants, independent tool-round caps, uniform per-tool deadlines, cumulative-error cooldown, coverage proofs, and layered byte denial budgets are removed. H1–H3 remain mandatory and cannot be disabled by clearing denyPatterns.
- The default overall deadline is `180000` ms; `0` expires immediately. At most an initial attempt and one retry share it. It is not 90 seconds, and zero does not disable the deadline.
- Required commands, conversations, and files go through the host's normal model channel and may reach the selected provider without plugin redaction. Audit, notices, and records remain independent and do not default to full capture. The earlier public package's memory-output defect has targeted changes; repeated reloads and late writes still need verification.
- File investigation uses host read permissions, without a plugin-specific Windows native handle component. Related host-permitted paths may be read. Non-Windows, Desktop, and real aliases remain incompletely verified.
- Settings use seven groups, model mappings separate match and target, and records distinguish final approval from model conclusion. Temporary disk-retention defaults are 0/0, disabling cleanup and allowing growth. A full session-choice store rejects new entries instead of silently evicting old choices.

### Upgrade actions

1. Save mode=off, select standard presets, back up configuration and records, and stop tasks safely. Restart safely and refresh after installation.
2. Review the data-sending change separately from other legacy usage or data choices. After confirming the effects, use settings, or apply the baseline and individual field names through deployment configuration. Keep the old version or leave takeover off if an effect is unclear. See [migration](<https://github.com/MC5Spear/dsh-approve-for-me/blob/874735ba0cfd818b460f878fc721b254c0ddefe1/docs/user-reference.en.md#migration>).
3. Check effective models, temperature, denial rules, deadlines, and records. Retained settings keep their explicit old values. Retired fields no longer take effect; the plugin does not rewrite user configuration.
4. Try approvals only with synthetic data in an isolated environment. Otherwise leave `mode=off`. If reviews are in progress, handle them first, then follow the [disable instructions](<https://github.com/MC5Spear/dsh-approve-for-me/blob/874735ba0cfd818b460f878fc721b254c0ddefe1/docs/user-reference.en.md#uninstall>).

### Verification at the time

In an isolated DSH rc.5 instance, `zai/glm-5.3-flash` independently reviewed a sandbox escalation to write a synthetic file. The page displayed an approval card, the model allowed the request on its first attempt, DSH recorded Allow once, and the resulting file contained the expected text. DSH rejected a separate write without an escalation request, and the plugin did not review it. This does not verify model denials or the effect of messages sent after a request.

The Chinese page supported opening settings, reviewing choices, and accepting the changes with the keyboard. Deferring kept approvals with DSH. The decision controls were hard to find, the disabled button did not explain why, and a standard preset also showed the migration notice. See [current issues (Chinese)](<https://github.com/MC5Spear/dsh-approve-for-me/blob/874735ba0cfd818b460f878fc721b254c0ddefe1/docs/issues.md>) for remaining theme, viewport, and accessibility checks.

### Verification on earlier builds

In an isolated DSH rc.5 installation, alpha.1 saved model concurrency limits in the old format. After DSH installed the published `155b32c` and restarted, the plugin stopped handling requests and left them to DSH. Installing an earlier fix build and restarting with the same data directory and unchanged settings restored plugin approval. With a local test model, DSH recorded “allow once” when a route had a free slot. The route with a limit of `0` received no review request, and its approval timed out in the queue. Saving and reloading through the settings page also preserved the zero limit and slashes within model IDs. The test environment denied the subsequent PowerShell launch, so successful command execution was not verified.

In a separate OpenCode Go comparison, both synthetic reviews were rejected without `x-opencode-session`. Adding only `dsh-opencode-go-x-session@1.2.2` yielded one model allow and one model denial. That comparison did not cover the full workflow from the host's approval request to tool execution, Desktop, or other RCs. See [current issues (Chinese)](<https://github.com/MC5Spear/dsh-approve-for-me/blob/874735ba0cfd818b460f878fc721b254c0ddefe1/docs/issues.md>) for other upgrade, usage, and safety issues.

The earlier public same-number alpha was fixed at `483e0cb43aaebdc95816f823c6121abd96bc4336`: it had 13 confirmed implementation defects and an rc.5 / `deepseek-flash` sample of five approvals (four allows, one denial) with three new files written. Those historical samples do not validate the maintenance candidate or offset current risks.

## 0.2.2-alpha.4+dsh.0.2.1-rc — alpha testing

The session composer no longer shows the full notice about review data. Settings still show the data-use explanation and the list of accepted upgrade changes. See the [complete changelog for this version](<https://github.com/MC5Spear/dsh-approve-for-me/blob/e7919adbb72057b02aaf8205c6886067d671ef9f/CHANGELOG.en.md>).

## 0.2.2-alpha.3+dsh.0.2.1-rc — alpha testing

Fixed legacy model concurrency settings that prevented the plugin from handling approvals. This public maintenance build stopped reading process startup arguments. See the [complete changelog for this version](<https://github.com/MC5Spear/dsh-approve-for-me/blob/e7919adbb72057b02aaf8205c6886067d671ef9f/CHANGELOG.en.md>).

## 0.2.2-alpha.2+dsh.0.2.1-rc — earlier unreleased candidate

This build used an earlier approval core. In its two 100-round scripted runs, 21 expected-allow cases produced only three and four allows, with eighteen and fifteen labeled false denials; the latter also had two unfinished cases. Observed writes after allows numbered two and three. Each run had one allow without a write due to a host permission error. It failed long-task acceptance and was not published. Old-mechanism results do not validate alpha.3; Git preserves the detailed historical documentation.

## 0.2.2-alpha.1 — DSH 0.2.1 RC maintenance line

This entry records the earlier public version. Use the [user reference](https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md) and [issues (Chinese)](https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/issues.md) at that published commit; other relative links resolve to the current source tree.

The full package version is `0.2.2-alpha.1+dsh.0.2.1-rc`. Its declarations accept DSH `0.2.1-rc.1`, `0.2.1-rc.2`, `0.2.1-rc.3`, `0.2.1-rc.4`, and `0.2.1-rc.5`, not other versions. Both host interface packages must match the target DSH version and come from the same installation.

### Upgrade actions

1. Back up configuration and records that need to be retained. Save `mode=off`, switch the host default and active sessions to standard permission presets, then wait for tasks to finish or stop them safely. Restart safely after installation and reload the page.
2. Check zero timeouts: `reviewer.timeoutMs=0` now immediately rejects as a timeout, and `reviewer.toolTimeoutMs=0` immediately returns a tool timeout. Use positive integers when waiting is needed. Zero human and queue timeouts still expire immediately. All millisecond fields have an upper bound of `2147483647`.
3. Check review budget defaults. When not set explicitly, `reviewer.timeoutMs` now defaults to 120000 ms and `reviewer.maxToolSteps` to 6 tool rounds (previously 90000 ms and 4 rounds). Explicitly saved values are kept; the upgrade only changes fields left unset. Save the old values explicitly if the previous behavior is wanted. Internal retries share the same tool-round limit as the first attempt and do not regain spent rounds.
4. Check the reviewer and fallback messages. Existing explicit `reviewer.temperature` values, including `0`, are retained. When omitted, the request no longer defaults to sending `0`; the model or provider chooses its sampling behavior. A provider rejecting an explicit value still causes review failure and requires a configuration change.
5. Check cross-turn authorization and history settings. `authorization.allowCrossTurn` defaults off; a previous persistent authorization does not enable it. Explicit zero legacy backfill limits still disable history tools. Explicit positive values remain compatibility caps; the call and scanned-event caps also tighten budgets shared across the whole approval. See [context and history settings](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#53-context-and-redaction>).
6. After confirming loading and configuration, set the plugin's Mode back to “Rule check + LLM review” (`mode=rules`) and save. Then select the Auto approval (`auto-approve`) preset in the intended session. Check the final outcome, actual model, and records with a harmless operation that genuinely needs escalation; see [how to enable](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#22-how-to-enable>) for the sequence. Switch back to standard presets before disabling or uninstalling too, to avoid an invalid default reference. See [removal and recovery](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#uninstall>).

### Approval and human decisions

- Added always-on dangerous-command checks for specified recursive or forced deletion forms, forced or recursive deletion with an uncertain target, and URL loading through `mshta` or a specified `rundll32` form. Emptying `denyPatterns` disables custom text rules only. See [command checks](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#command-checks>) for matched forms and ways to make a new request.
- Each review fixes its available authorization material when it obtains an execution slot. Later messages, corrections, or revocations do not enter the decision, and internal retries keep the same range. To stop an unsettled approval, reject on a visible card in time or confirm that the host cancelled the original request. Queuing a message is not an emergency stop.
- Main-session cards show the request reason, command, status, and available countdown, and accept human answers before automatic settlement. `fallback=ask` hands over only after review has not allowed; it does not require confirmation before every automatic allow. Closing or refreshing the page, or disconnecting, does not cancel approval.
- User-forked sessions use their own preset and retain a human channel. Delegated subagents are covered according to the delegation root's preset and have no human fallback during takeover. Root-preset changes update children still following its display name without changing their existing sandbox scope.
- Uncovered requests retain the host's results, exceptions, and cancellation behavior. A provider stream ending in failure can no longer allow from leftover response text. Notices distinguish provider failure, safety denial, and timeout. A human timeout after a review conclusion retains that conclusion and its reason in the notice.
- Global, per-session, and per-model concurrency limits can be configured separately, as can whether queue waiting consumes review time. Preparation, evidence gathering, model judgment, and internal retries share one review budget. Cooldown now keeps its original deadline despite late results or repeated threshold hits; expiry or manual clearing resets the counts.

### Repairs and limitations at the time of that public alpha

That alpha did not pass stable acceptance. DSH Desktop may stop installation if it blocks the `koffi` install script; see [install script troubleshooting](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#install-script-approval>). At some window widths, Collapse on an approval card may only change the button label. See [known issues](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/issues.md>) for directory-search timeout cleanup, truncation records, and remaining verification gaps. The repairs below do not establish complete product acceptance:

- Password-boundary ambiguity replaces matching transcript rows and structured action entries in full. Production history assembly now retains per-row failure status: ambiguity placeholders do not count as complete delivery of the original and cannot support an allow basis. Record details also explain `redaction-ambiguous`. Real-model understanding of authorization, restrictions, and revocations remains unverified.
- Final-handle checks include general sensitive names and reject unavailable final-path observations. Verified ancestor-junction and sensitive-root-move counterexamples return no content; the real 8.3-name matrix remains unverified. `grep` redacts the whole file body before matching to retain multiline private-key context. Match paths now use the same redaction list; failed path redaction does not return the affected original path.
- Cross-generation full-text writes now read the current configuration owner's redaction list, and child-coverage audit text accurately describes retained policy. Consecutive real-host reloads remain unverified.
- Basis-correction guidance distinguishes available tools from withdrawn tools. Long-message completion now asks the reviewer to leave room for response wrapping and JSON escaping. The original return budget still applies to body plus wrapping; an overrun refuses the body and withdraws further tools. Real-model segment selection and normal-task usability remain unverified.
- When a designated-file settlement recheck fails, both direct rejection and subsequent human-timeout notices explain that the model allow was not honored. Both languages direct the user to verify the object, version, and authorization rather than labeling it a channel failure and recommending an unchanged retry.
- The storage-write probe adds isolated-copy confirmation and activity checks. It is not for everyday instances; follow the prerequisites in the source verification guide.
- Fixed premature slot release in production final cleanup. Once work has started, settlement retains its slot until actual task exit. Separate cleanup handles early assembly exit, synchronous setup failures, and late assembly handles. Dependencies that ignore cancellation can still leave later requests waiting or timing out; repeated requests are not a recovery method.
- Nested redaction in directory `grep` no longer queues for its own isolation pool slot, avoiding mutual waits between two searches. The exemption ends with its parent search. Body and path redaction use the remaining tool time, and path batches and per-item retries check parent liveness. Stopping the entire tool still has gaps: work can continue after slow enumeration or an asynchronous open, and a later-started search session can retain its slot until its own deadline. After an outer timeout, check background-task exit rather than repeatedly resubmitting.
- Any directory `grep` skips of oversized files, unverifiable candidates, files with failed body or path redaction, or overlong lines now mark default summaries and query status as `partial`. Audits, the protocol, and details retain per-category counts, but details still show raw category codes without readable meanings or file/line units in either language. Limit-only truncation also remains incomplete in default records. Older records without fields are not backfilled. A single-file path-redaction failure now explicitly says the path was not sent, instead of being confused with a body-redaction failure.
- History tools distinguish permanent ambiguity from retryable execution failures. Failure placeholders no longer establish the whole event's length. A reference still bound to a placeholder cannot support an allow basis, even after successful delivery through another reference. Once the channel recovers, the reviewer can reread the original reference or search again within the remaining budget and complete delivery of the real redacted text. Permanent ambiguity remains unrecoverable, and real-model semantic judgment remains unverified.

See the [English user reference](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#known-issues>) for impact and handling, and the [current issue register (Chinese)](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/issues.md>). These repairs do not change defaults or compatibility declarations.

### Models, authorization, and evidence

- Reviewer selection follows session choice → acting-model mapping → global default. An unavailable upper-layer choice goes directly to the global default. Only an empty global default follows the acting Agent's model, using an independent call. The interface shows the failed choice and actual fallback.
- Model mappings can match any provider or one named provider and retain complete model ids. Duplicate conditions cannot be saved. Legacy `byParentModel` remains readable; slash-containing keys are migrated only after their intended meaning is confirmed.
- Trusted task and authorization text is sampled separately from recent execution evidence, reducing displacement by tool output. Dedicated history tools let the reviewer query its session and host-verified delegation sources. Omission, trimming, read failure, disabled collection, and budget exhaustion are identified separately.
- Before an automatic allow, the plugin checks cited sources, turns, and original text; instruction-file messages also require the quote to match the cited fragment. Direct task requests and permission statements are both citable without particular granting words. A matching quote does not establish semantic authorization: the model still judges whether it covers this target and its side effects. See [review material and authorization checks](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#71-what-the-reviewer-sees>) for source, cross-turn, and missing-evidence limits.
- Added a history-tool switch, cross-turn authorization setting, extra evidence directories per workspace, and resource budgets for tools, scanning, returned content, and model calls. Saved settings affect new requests; in-flight requests keep their values. See [all configuration fields](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#configuration>) for defaults and zero behavior.
- Added an evidence-completion reminder: not seeing authorization in truncated material does not prove the user gave none. The reviewer should use history tools to retrieve the relevant original text needed for the decision. If necessary evidence is still missing or budgets are exhausted, existing settlement rules apply; missing evidence is not grounds to allow.
- Added optional interpreter-semantics reminders for assignments, path expansion, directory changes, and execution after errors. `reviewer.interpreterHints` defaults on. Turning it off removes only interpreter-specific and unknown-interpreter reminders; evidence-completion guidance, built-in dangerous-command checks, base judgment, and actual permissions are unchanged. Selection follows the interpreter that actually executes the action: leading invocation operators select the inner executing interpreter's reminder, and mixed-interpreter command strings get the neutral reminder; see [interpreter reminders](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#interpreter-hints>) for limits and handling.
- Local evidence uses workspace and explicit extra-directory grants. Windows reads bind to file objects and check sensitive paths and names on the actual final handle. Other platforms currently return `path-binding-unavailable` without local content. Redacting the body first does not establish that every result field is masked; see [local evidence limits](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#local-path-limits>).
- Default redaction supports quoted password assignments, JSON, and escaped value content, while key-prefix matching reduces masking of ordinary words. The added ambiguity check is active only when the default password-assignment rule is present and does not identify every secret form. See [redaction limits and handling](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#redaction-defaults>) for the criteria, missing-evidence handling after replacement, and remaining boundaries.

### Settings and records

- Settings support per-field resets, millisecond-to-second readouts, structured model mappings, and more budget controls. Drafts take effect only after saving; failed saves retain them.
- Review records separate the model conclusion from final approval and expose authorization references, query coverage, material scope, and settlement checks. Summaries can contain private data. `capture=off` neither stops summary recording nor deletes history. Full-text writes read the current configuration owner's list through the coordination domain; production-module integration is verified, but consecutive real-host reloads are not. Rows already on disk are not retroactively redacted. Before upgrading or changing rules, read [record-redaction limits and handling](<https://github.com/MC5Spear/dsh-approve-for-me/blob/ebab35fad04c4cfde33b56a779df622d1057384e/docs/user-reference.en.md#trace-redaction-limits>).
- Fixed loss of new records when retention cleanup raced with renewed writes to a session. The read-back window, single-file rotation, and maximum of 50 session files remain separate limits. Back up before rotation for long-term retention.
- If the session-model choice file is corrupt, the next save first makes a complete backup, then rebuilds from an empty table. The latest three backups are retained; previous choices must be set again. A failed backup leaves the original untouched and rejects the save.
- The package installation declaration supplies the Auto approval preset; install/remove scripts no longer rewrite profile configuration. Host-saved presets and plugin data can remain after removal; follow the user reference for cleanup.
- Added Chinese and English home pages, changelogs, and complete user references covering installation, settings, approval, privacy, troubleshooting, and removal.

## 0.2.0 — First public version

First public release, targeting DeepSeek Harness `0.2.0-rc.2`, with tag `v0.2.0`.

### Features at that time

- Independent LLM review for each covered sandbox escalation, returning `allowed-once` for an allow and notifying the acting Agent of a dangerous-action denial.
- Default rejection on timeout, call failure, unparseable output, unavailable models, queue failure, or cooldown. Safety denial, timeout, and channel failure had different notices. Failures could be submitted for review again rather than being treated as danger verdicts.
- `denyPatterns` defaulted to empty. Explicit rules rejected matches without model or human override. The built-in dangerous-command checks described for 0.2.2 were not present then.
- Read-only `read_file`, `list_dir`, `glob`, and `grep`, restricting credentials, UNC paths, and device paths. That version used Node file interfaces, without workspace writes or network access by those tools.
- Optional human fallback, early human answers during review, delegated-subagent coverage, and reviewer cooldown after repeated denials or errors.
- A package-details settings form with explicit Save and per-field reset, plus per-session reviewer and effort selection in the input area with persisted choices.
- Approval cards, a review-record view, redacted stderr audit, and independent Chinese/English switches for the interface and model-facing text. Full-text details depended on `ui.trace.capture`.
- Loading through public host plugin interfaces without requiring host-source modifications.

### Upgrading from early internal versions

- Starting with 0.1.7, the plugin no longer read a separate `settings.yaml`. User settings were imported once from the profile patch's `config:` block, and the settings entry moved to the package details page.
- The factory reference list for `denyPatterns` became an empty array. Text blocking needed explicit configuration.
- `reviewer.maxTokens=0` meant no explicit output cap was sent to the provider; the model or provider default applied. A small explicit cap could leave a reasoning model without a usable conclusion.

When moving from this version to the 0.2.1 RC maintenance line, choose the matching plugin and check the timeout, authorization, dependency, and preset migration actions above. Historical entries are not current usage instructions.
