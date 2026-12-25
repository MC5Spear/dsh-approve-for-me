# dsh-approve-for-me

[中文](<README.md>) · English

dsh-approve-for-me is a third-party automatic approval plugin for DeepSeek Harness (DSH). It keeps the workspace sandbox active: when the assistant asks for broader permissions, the plugin runs mandatory denial rules first, then asks an independent review model to judge the request against your instructions, relevant context, and the actual action. Each approval covers that request only. This project is not affiliated with DeepSeek.

## Supported versions

The current build is **`0.3.0-alpha.23+dsh.0.3.0-rc`** (alpha prerelease; passed pre-release acceptance, not yet promoted to stable). DSH `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, and `0.3.0-rc.5` all share the same `0.3.0-rc` package. Node.js must satisfy `^24.22.3 || >=26.13.1`.

The older `0.2.0`, `0.2.1`, and frozen `0.2.1-alpha` branches are no longer maintained and there is no `0.2.2` port. See [current issues and boundaries (Chinese)](<docs/issues.md>) for known limits and unverified platforms.

## Four things to know before enabling

1. **Keep must-approve actions on a standard preset.** Once automatically approved, DSH executes immediately. Models can still make mistakes, and full-access actions that never trigger approval are outside plugin protection. For high-risk or non-repeatable actions, choose a standard preset outside plugin coverage that lets a person decide.
2. **Reviews see what entered the session before the request.** By default the plugin provides all user messages and formal Q&A from the task and relevant ancestor sessions in chronological order while thinning unrelated tool logs; only when pure user wording overflows the model window does it run batched approval-specific semantic compression with sequence positions for lookback. Sending a new message does not cancel a pending request; stop obsolete tasks first when changing plans mid-session.
3. **Serial by default per task, and allow-once covers one request.** Within a task, arrival order is preserved across queueing, cross-model waits, and HTTP 429 backoffs. An allow covers that request only—it does not guarantee tool execution succeeded or stop a later retry request.
4. **Review context goes to the chosen review model service.** Commands, relevant conversation, and needed file contents are sent directly to the selected review service (which may include private project content, and calls or retries may incur charges). If stored session model choices are damaged, the plugin backs up the file and blocks affected sessions and inheriting subagents rather than silently redirecting to another service. Remote execution approval is not supported; [network share reads](<docs/user-reference.en.md#shared-drive-reads>) are off by default; upgrading from earlier prereleases has no migration confirmation screen—check [upgrade changes](<docs/user-reference.en.md#migration>) first.

<a id="install-web"></a>
## Install and verify

Before updating an existing installation, turn off coverage in **Core settings** and save, switch active sessions back to a standard preset, and back up settings and records.

1. **CLI install (recommended when you have a `.tgz` archive):** Run `dsh plugin --profile web add --ignore-scripts --save-exact <archive-absolute-path>` against the target DSH profile (see [user reference](<docs/user-reference.en.md#install-script-approval>)). You can also enter the verified `.tgz` absolute path on the machine running DSH in the **Plugins** third-party install dialog.
2. **Pack and install from the source root** (requires npm and a working pnpm for DSH):

   ```powershell
   git rev-parse HEAD
   $package = (npm pack --ignore-scripts --json | ConvertFrom-Json)[0]
   if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
   $archive = Join-Path $PWD.Path $package.filename
   Get-FileHash -Algorithm SHA256 $archive
   dsh plugin --profile web add --ignore-scripts --save-exact $archive
   ```

3. **Restart and verify:** Restart DSH safely as prompted, reload the page, and check the full loaded version, settings page, and Auto approval preset under **Plugins → Installed**. If the preset is missing from the menu, see [older permissions table handling](<docs/user-reference.en.md#restore-preset>).
   - **Re-enabling after disabling:** The DSH plugin details page has two independent switches—the top package switch and the **Included components** switch below. If re-enabling does not take effect, confirm the lower component switch is also on; if DSH started while the plugin was disabled and you re-enabled it afterward, restart DSH safely as shown on the page.
4. **Check settings and run one test:** Confirm the default review model, per-review time limit (in seconds), and fallback in **Core settings**; if coverage was turned off, switch it back on and save. Open a new session, select `auto-approve` (shown as “自动审批”, not the official `auto` preset), try one harmless escalation outside the workspace, and verify the reviewer, rationale, and outcome in **Review records**.

## Day-to-day usage

- **Model selection order:** Session choice → delegation root’s explicit choice → acting-model rules → global default (blank calls the acting model independently). An unavailable model follows the fallback chain; a damaged choice file fails closed until reselected—see [choice recovery](<docs/user-reference.en.md#choice-recovery>) and [model selection](<docs/user-reference.en.md#models>).
- **Changing accounts or credentials:** Recipients are identified by provider and model IDs. Wait for in-flight reviews to finish before switching accounts behind the same model name.
- **Early takeover and handoff:** Main sessions and regular forks show a neutral compact bar during automatic review; choose **Inspect / Take over** to expand and decide early. Only a true manual handoff turns into a yellow warning card. Delegated subagents have no manual fallback. **Sending a message is not an emergency stop**—click Reject or cancel the request in DSH.
- **Review records:** Filter by **All / Denied & failed / Manual** in [Review records](<docs/user-reference.en.md#evidence-records>). The command box supports expansion and full copy (with clear labels when redacted, uncaptured, or truncated); verify actual execution results in the session.
- **Disk retention:** Summaries are saved without automatic cleanup by default. Back up before enabling cleanup limits; see [disable and uninstall](<docs/user-reference.en.md#uninstall>) before removing or reinstalling.

[User reference](<docs/user-reference.en.md>) · [Changelog](<CHANGELOG.en.md>) · [Current issues and boundaries (Chinese)](<docs/issues.md>)

## License

This project uses the [MIT license](<LICENSE>). Some review templates, refusal instructions, and policies come from or are adapted from OpenAI Codex. See [third-party notices](<NOTICE>) and the [Apache-2.0 license](<LICENSES/Apache-2.0.txt>).
