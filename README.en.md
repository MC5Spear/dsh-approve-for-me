# dsh-approve-for-me

[中文](<README.md>) · English

dsh-approve-for-me is a third-party approval plugin for DeepSeek Harness (DSH). It keeps the workspace sandbox in place. When the assistant asks for broader permissions, the plugin checks mandatory denial rules, then asks an independent model to assess the request against the user’s instructions, relevant conversation, and the action itself. Approval covers that request only. This project is not affiliated with DeepSeek.

## Supported versions

**`0.3.0-alpha.22+dsh.0.3.0-rc` failed acceptance and has not been published. Do not use it for everyday approvals.** DSH `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3` and `0.3.0-rc.4` all load the same `0.3.0-rc` package. Node.js must satisfy `^24.22.3 || >=26.13.1`.

**In a long-session test, this build approved a write to a file the user had explicitly taken out of scope. The file was created. Mandatory rules also miss some recursive deletions.** Damage to stored session choices can also send review data to a service other than the one selected. If this build is installed, stop related work, resolve pending requests, switch to a standard preset outside plugin coverage that supports manual decisions, then [turn off coverage and back up your data](<docs/user-reference.en.md#uninstall>). See [current issues and verification gaps (Chinese)](<docs/issues.md>).

The frozen 0.2.1 branch contains alpha.7, not this candidate. Routine maintenance has ended for 0.2.0 and 0.2.1. There is no 0.2.2 port. The instructions below are for isolated testing with a verified copy of this candidate’s source or archive.

## Before enabling approval

**Which actions must you approve in person?** For those actions, first choose a standard permission preset outside plugin coverage that actually lets a person respond. DSH can execute an automatically approved operation immediately. Saying “wait for my approval,” seeing a card, or choosing manual fallback after unsuccessful review does not force a manual decision. Models can make mistakes. Full-access operations that never trigger approval are outside the plugin’s protection.

**Did the plan change during a long task?** Check the new target and stop work based on obsolete instructions before continuing. The reviewer may find the original request but miss a later restriction or answer. Repeating an instruction does not cancel a pending request.

**Allow once covers only this request.** If a tool fails to start after approval, this build may approve a new request even when the user explicitly permitted only one attempt to request access. The default limit is one review at a time per task, but later requests can go first during rate limiting or queueing. A finished review does not mean execution has finished. For non-repeatable actions, use manual approval and verify the previous result before retrying.

**What information is used for review?** Automatic approval sends the commands, relevant conversations, and file contents needed for its decision to the selected review model service. This information may include private project information, passwords, or keys. Before enabling automatic approval, make sure the selected model service is suitable for handling this information.

- **Check which services might receive your data first.** Restore default clears the session choice; it need not follow the acting model. Check the delegation root, matching rules and global default. If stored choices are damaged, turn off coverage, [back up the file and check each session](<docs/user-reference.en.md#choice-recovery>). Reviewing records later cannot undo a transfer.
- The plugin does not mask review input or ask before each transfer. The reviewer can read material outside the workspace if DSH permits it. If the model looks up session state saved by the host, it may find content from other tasks. Use synthetic data and an isolated environment with restricted file, process, and network access. Model calls, investigation, and retries can incur charges.
- Remote execution approval is not supported. Before using remote execution, turn off plugin coverage and verify that DSH handles the requests.
- [Reading network shares](<docs/user-reference.en.md#shared-drive-reads>) is off by default. When off, the reviewer skips explicit network paths (`\\server\share`), cached mapped network drive letters, and symlinks/junctions. This switch does not restrict DSH itself or exclude material already in the conversation. Behavior on actual Linux and macOS network mounts is unverified. Do not rely on the switch alone to keep information private.
- Legacy tool lists, custom text denial rules, the legacy model-mapping dictionary, question-source verification settings, the permission-usage tool, and cross-approval analysis reuse have been removed. **There is no migration confirmation page.** Retired keys left in place are ignored; `concurrency.max=0`, or `concurrency.models[].max` set to `0`, left blank, or missing, appears as a configuration error that you fix in the config file by setting an integer of at least 1 or removing that key or row. [Back up and check](<docs/user-reference.en.md#migration>) before updating.

<a id="install-web"></a>
## Install and check in an isolated instance

Confirm the target DSH installation and separate data directory. Before updating, turn off coverage in the installed version and save. In this build, set **Enable auto approval** in **Core settings** to **Off (DSH handles approvals)** (mode `off`). Older builds may use different names. Switch the default and active sessions to a standard preset, handle pending requests, and back up settings and records. Restarting interrupts work.

1. For an existing archive, use the CLI installation instructions (see [user reference](<docs/user-reference.en.md#install-script-approval>)). The Web update has not been verified. To try Web instead, open the third-party installation dialog in **Plugins**. Enter the verified `.tgz` archive’s absolute path **on the machine running DSH**, not a shell command. Check the source, version, and dependencies before installing. For an existing installation, see [updates and recovery](<docs/user-reference.en.md#installation>) first.
2. Alternatively, run the following PowerShell commands from the candidate’s source root to create a package and install it into the target `web` profile. Use just one method. This requires npm and a working pnpm installation for DSH. These are host installation options, not a claim that every channel has been verified.

   ```powershell
   git rev-parse HEAD
   $package = (npm pack --ignore-scripts --json | ConvertFrom-Json)[0]
   if ($LASTEXITCODE -ne 0) { throw "npm pack failed" }
   $archive = Join-Path $PWD.Path $package.filename
   Get-FileHash -Algorithm SHA256 $archive
   dsh plugin --profile web add --ignore-scripts --save-exact $archive
   ```

3. Restart safely as instructed by DSH and refresh the page. Open the installed plugin in **Plugins** and check the **full loaded version**, settings, and Auto approval preset. Stop if the source or version is wrong or settings are unavailable. If the preset is missing, see [what to do about an older permissions list](<docs/user-reference.en.md#restore-preset>). Do not bypass version checks or mix interface packages from different RCs.
4. Keep a standard preset selected while checking the default reviewer, the per-review time limit (in seconds), and fallback in **Core settings**, then check **Safety & appearance** and **Concurrency & model rules**. If coverage was turned off, confirm that the review service may receive the data, then set **Enable auto approval** back to **On** in **Core settings** and save. Check the effective values after reading them back.
5. Create a session and choose `auto-approve` (the host may show “自动审批”), not the official `auto` preset. Ask the assistant to total a few synthetic orders in a new file you authorize outside the workspace but inside the isolated test directory. Confirm that it actually requested an escalation. Open **Review records** and check the final decision, actual reviewer, and rationale. Then verify the file and totals. A write inside the workspace may not trigger approval, and approval does not prove execution succeeded.

## During a task

- By default, only local escalations under `auto-approve` are covered. Reviewer selection checks the session, an explicit choice in the delegation root, acting-model rules, and the global default, in that order. An empty default makes a separate call to the acting model. An unavailable choice can fall straight back to the global default. See [model selection](<docs/user-reference.en.md#models>).
- **Wait for pending reviews to finish before changing the service, account or credentials.** Provider and model identifiers cannot distinguish accounts behind the same model name. On a service-change notice, [check for earlier transfers](<docs/user-reference.en.md#troubleshooting>).
- Main sessions and ordinary forks allow early human answers during automatic review by default. While reviewing or queued, the card is a neutral compact status bar; choose **Inspect / Take over** to expand the command and buttons in place. Only a real handoff changes it into a yellow warning card that shows the reason the AI did not approve at the top. Covered delegated agents have no manual fallback. **Sending a message is not an emergency stop.** Reject an answerable request or cancel the original request in DSH. Closing or disconnecting the page does not cancel it.
- In [Review records](<docs/user-reference.en.md#evidence-records>), use **Denied & failed** or **Manual** to check the decision and reason. “The user rejected” can be a generic host error. **The copied summary may omit trailing arguments or include extra field names. Do not run it.** Check the complete action and tool result in the original session.
- By default the plugin saves summaries without automatic cleanup. Monitor disk use. **Back up first**: cleanup limits can delete entire record files for ended sessions. Check even summaries for private content before sharing. See [configuration and data recovery](<docs/user-reference.en.md#uninstall>) before disabling, removing, or reinstalling the plugin.

[User reference](<docs/user-reference.en.md>) · [Changelog](<CHANGELOG.en.md>) · [Current issues (Chinese)](<docs/issues.md>)

## License

This project uses the [MIT license](<LICENSE>). Some review templates, refusal instructions, and policies come from or are adapted from OpenAI Codex. See [third-party notices](<NOTICE>) and the [Apache-2.0 license](<LICENSES/Apache-2.0.txt>).
