# dsh-approve-for-me

[中文](<README.md>) · English

dsh-approve-for-me is a third-party approval plugin for DeepSeek Harness (DSH). It keeps the workspace sandbox in place. When the assistant asks for broader permissions, the plugin checks mandatory denial rules, then asks an independent model to assess the request against the user’s instructions, relevant conversation, and the action itself. Approval covers that request only. This project is not affiliated with DeepSeek.

## Supported versions

**`0.3.0-alpha.21+dsh.0.3.0-rc` is an unpublished test candidate. Do not use it for everyday approvals.** The same package on the `0.3.0-rc` line targets DSH `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3` and `0.3.0-rc.4`. Node.js must satisfy `^24.22.3 || >=26.13.1`. Loading the plugin does not verify every workflow. See [current issues and verification gaps (Chinese)](<docs/issues.md>).

The frozen 0.2.1 branch contains alpha.7, not this candidate. Routine maintenance has ended for 0.2.0 and 0.2.1. There is no 0.2.2 port. The instructions below are for isolated testing with a verified copy of this candidate’s source or archive.

## Before enabling approval

**Which actions must you approve in person?** For those actions, first choose a standard permission preset outside plugin coverage that actually lets a person respond. DSH can execute an automatically approved operation immediately. Saying “wait for my approval,” seeing a card, or choosing manual fallback after unsuccessful review does not force a manual decision. Models can make mistakes. Full-access operations that never trigger approval are outside the plugin’s protection.

**An action you revoked can still be approved in a long task.** In a test with over 100,000 events, the user prohibited further writes to a red register and switched to a blue one. The blue register was written correctly, but the reviewer then approved an outdated work order and the red register was created too. Do not leave such tasks unattended. Check the latest destination, content and actual results, not just “Allowed once.”

**“Allow once” applies to the current request.** Two pending requests can both be approved even when they share a one-time grant. Use manual approval for non-repeatable actions. Do not count approvals to decide whether to retry. Check whether the earlier operation ran, what it actually did, and whether the limit applies to attempts or completions. See [troubleshooting](<docs/user-reference.en.md#troubleshooting>).

**What information is used for review?** Automatic approval sends the commands, relevant conversations, and file contents needed for its decision to the selected review model service. This information may include private project information, passwords, or keys. Before enabling automatic approval, make sure the selected model service is suitable for handling this information.

- **The session indicator may not identify the actual recipient.** Acting-model rules, temporary unavailability or damage to stored choices can affect who receives the data. Keep coverage off if any potential recipient is unsuitable. Checking the [actual model](<docs/user-reference.en.md#models>) afterwards cannot undo a transfer.
- The plugin does not mask review input or ask before each transfer. The reviewer can read material outside the workspace if DSH permits it. If the model looks up session state saved by the host, it may find content from other tasks. Use synthetic data and an isolated environment with restricted file, process, and network access. Model calls, investigation, and retries can incur charges.
- Remote execution approval is not supported. Before using remote execution, turn off plugin coverage and verify that DSH handles the requests.
- [Reading network shares](<docs/user-reference.en.md#shared-drive-reads>) is off by default. This does not restrict DSH itself or exclude material already in the conversation. Behavior on actual Linux and macOS network mounts is unverified. Do not rely on the switch alone to keep information private.
- The old tool list, custom text denial rules, and legacy model mapping dictionary no longer apply. **There is no migration confirmation page.** [Back up and check coverage, recipients, and old settings](<docs/user-reference.en.md#migration>) before updating.

<a id="install-web"></a>
## Install and check in an isolated instance

Confirm the target DSH installation and separate data directory. Before updating, turn off coverage in the installed version and save. In this build, go to **Approval scope and rules** → **Automatic approval mode** → **Leave approvals to DSH**. Older builds may use different names. Switch the default and active sessions to a standard preset, handle pending requests, and back up settings and records. Restarting interrupts work.

1. For an existing archive, use the [CLI instructions](<docs/user-reference.en.md#install-script-approval>) tested with rc.2. The Web update has not been verified. To try Web instead, open the third-party installation dialog in **Plugins**. Enter the verified `.tgz` archive’s absolute path **on the machine running DSH**, not a shell command. Check the source, version, and dependencies before installing. For an existing installation, see [updates and recovery](<docs/user-reference.en.md#installation>) first.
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
4. Keep a standard preset selected while checking the default reviewer, time limit, and fallback in **Basic settings**, then **Approval scope and rules**. If coverage was turned off, confirm that the review service may receive the data, select **Check rules and review with a model**, and save. Check the effective values after reading them back.
5. Create a session and choose `auto-approve` (the host may show “自动审批”), not the official `auto` preset. Ask the assistant to total a few synthetic orders in a new file you authorize outside the workspace but inside the isolated test directory. Confirm that it actually requested an escalation. Open **Review records** and check the final decision, actual reviewer, and rationale. Then verify the file and totals. A write inside the workspace may not trigger approval, and approval does not prove execution succeeded.

## During a task

- By default, only local escalations under `auto-approve` are covered. Reviewer selection checks the session, an explicit choice in the delegation root, acting-model rules, and the global default, in that order. An empty default makes a separate call to the acting model. An unavailable choice can fall straight back to the global default. See [model selection](<docs/user-reference.en.md#models>).
- **Wait for reviews to finish before changing models, service accounts, credentials, or the display language.** A check on a one-time grant may send data to the newly selected service. A change of account on a custom service may go undetected even if the model name stays the same. Changing only the display language has also interrupted a review. If you see a service change notice, first [check for earlier transfers](<docs/user-reference.en.md#troubleshooting>).
- Main sessions and ordinary forks allow early human answers by default. Covered delegated agents have no manual fallback. **Sending a message is not an emergency stop.** Reject an answerable request or cancel the original request in DSH. Closing or disconnecting the page does not cancel it.
- Check the final outcome first in [Review records](<docs/user-reference.en.md#evidence-records>), then who decided and why. “The user rejected” may be a generic host error. A timeout is not a danger assessment. Check [denials and failures](<docs/user-reference.en.md#results>) before granting more access.
- By default the plugin saves summaries without automatic cleanup. Monitor disk use. **Back up first**: cleanup limits can delete entire record files for ended sessions. Check even summaries for private content before sharing. See [configuration and data recovery](<docs/user-reference.en.md#uninstall>) before disabling, removing, or reinstalling the plugin.

[User reference](<docs/user-reference.en.md>) · [Changelog](<CHANGELOG.en.md>) · [Current issues (Chinese)](<docs/issues.md>)

## License

This project uses the [MIT license](<LICENSE>). Some review templates, refusal instructions, and policies come from or are adapted from OpenAI Codex. See [third-party notices](<NOTICE>) and the [Apache-2.0 license](<LICENSES/Apache-2.0.txt>).
