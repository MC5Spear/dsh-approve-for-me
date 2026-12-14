# dsh-approve-for-me

[中文](<README.md>) · English

dsh-approve-for-me is a third-party automatic approval plugin for long-running DeepSeek Harness (DSH) tasks. When an operation needs broader sandbox permissions, the plugin checks mandatory safety rules and then asks an independent model to judge the operation against the task and its likely effects. The aim is to let routine steps proceed within the original request without repeatedly asking for permission.

The DSH sandbox remains in place. Each approval covers one operation. The plugin is not affiliated with DeepSeek.

## Available version and scope

**Routine maintenance has ended for DSH 0.2.0 and 0.2.1.** Alpha.7 is the last test build for the 0.2.1 RC line. It will not be promoted to stable. The old stable branch is for reference only. Development is moving directly to DSH 0.3.0, skipping DSH 0.2.2. The instructions below reproduce the old build and do not apply to either newer host.

| Component | Requirement |
| --- | --- |
| Plugin | `0.2.2-alpha.7+dsh.0.2.1-rc`, runtime code `75f13fc` |
| DSH compatibility | The `0.2.1-rc` line declares `0.2.1-rc.1` through `0.2.1-rc.5`; this does not mean workflows have been verified on all five versions |
| Node.js | Requires `>=20` and must also meet the target DSH runtime requirements |

**This alpha is for isolated Windows testing only. Do not use it for everyday automatic approval.** Keep important files and real accounts out of the test environment.

**Need to approve an action yourself?** Before requesting it, choose a standard preset outside the plugin’s coverage and make sure a human can answer. You can answer while automatic review is in progress. Once the plugin approves an action, DSH can run it without waiting for human confirmation. Saying “wait for my approval” in chat does not switch approval modes. See [usage limits](<docs/user-reference.en.md#known-issues>) and [current issues (Chinese)](<docs/issues.md>).

**Allow automatic approval to read network shares** is off by default. On Windows, the plugin then skips direct share paths and mapped drives. It no longer asks DSH to access the working directory to verify its location when review starts. This setting does not limit DSH’s own file access or exclude material already in the session. It does not control network mounts on other platforms. Test from a local working directory. See [network shares](<docs/user-reference.en.md#shared-drive-reads>).

When upgrading from a version with a tool list or custom text denial rules, review each nonempty legacy setting separately. Tool names no longer filter covered escalation requests. A model may now allow an action previously blocked by a text rule. DSH handles approvals until acceptance and does not enforce the old rules.

## Before enabling: where information goes

Automatic review sends the commands, relevant conversations, and file contents needed for its decision to the selected review model service. **The plugin no longer redacts this material before sending it. It may include private information, passwords, or keys.** Investigation may read related paths outside the workspace when DSH permits it. Choose a model service suitable for that data, and restrict the files, processes, and networks the reviewer can reach before enabling it. Changing sessions or data directories alone is not isolation. See [usage limits](<docs/user-reference.en.md#known-issues>) for investigation behavior and unverified conditions.

When an upgrade needs a decision, choose **Open plugin settings** in the session. The page does not explain every change to how the plugin sends data. Read [migration](<docs/user-reference.en.md#migration>) first. If you are not ready to accept, choose **Decide later**. Accepting removes the list of changes from the page.

Records default to summaries. Masking can miss private information and does not rewrite old files. Inspect records before sharing and check data-directory permissions before enabling full capture. Review calls may be billed, and investigation and retries increase usage.

## Installation

These instructions use DSH `0.2.1-rc.5` Web. For verified source or an archive, see [local installation](<docs/user-reference.en.md#install-script-approval>).

Before installing or updating:

1. If already installed, open **Approval scope and rules** in plugin settings, set **Automatic approval mode** to **Leave approvals to DSH** (`mode=off`), and save. Switch the default and active-session permission presets to a standard preset such as `workspace-write`.
2. Wait for tasks to finish or stop them safely. Back up user configuration and needed records. The restart interrupts running work; restart service deployments from a management terminal outside the service process tree.
3. Confirm the target profile, Git, and pnpm. Check pnpm with `corepack pnpm --version`. The example uses profile `web`.

<a id="install-web"></a>
### Install or update in DSH Web

**Updating an existing installation?** Follow the [removal instructions](<docs/user-reference.en.md#uninstall>) and uninstall the old version in **Plugins**, keeping your configuration and records. This DSH version has no one-click **Update** for third-party plugins. Skip removal for a new installation.

1. Open **Plugins** and select **Add plugin**, or choose **Install a third-party plugin** from the adjacent menu. Both open the same dialog.
2. Paste **one** of these addresses into **Package name or address**, not a shell command.

   **By commit** to reproduce [alpha.7](<https://github.com/MC5Spear/dsh-approve-for-me/commit/ea8f06210acdda9b34fe9bbf376eb92d1ee15025>) exactly:

   ```text
   github:MC5Spear/dsh-approve-for-me#ea8f06210acdda9b34fe9bbf376eb92d1ee15025
   ```

   **By branch** to install the revision the [branch](<https://github.com/MC5Spear/dsh-approve-for-me/tree/adapt/dsh-0.2.1-alpha>) points to at installation time. It is frozen at alpha.7. This does not enable automatic updates:

   ```text
   github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha
   ```

3. Check the repository and branch or commit, then select **Install**. If a confirmation appears, check the source before proceeding. If **Enable now** appears after installation, check the version before enabling. Enabling loads existing settings. Do not assume automatic approval is off. Keep a standard preset selected and check the approval mode, scope, and upgrade notices.
4. Restart safely or reload the page if prompted, then verify the loaded version as described below. If the source or version differs, do not use automatic approval.

### Install from the command line

Skip this if you installed through Web. This command pins alpha.7. To use the branch instead, replace the last argument with the branch address above.

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#ea8f06210acdda9b34fe9bbf376eb92d1ee15025
```

Restart DSH safely, then reload the page. See [installation reference](<docs/user-reference.en.md#installation>) for source directories, local packaging, pinned revisions, and troubleshooting. This version no longer requires a plugin-owned `koffi` dependency or install-script permission. Do not install another native component to resolve an old warning.

### Verify and try alpha.7

1. Open Plugins → Installed → `dsh-approve-for-me`. Check the full version and settings form.
2. Find the plugin's Auto approval preset (`auto-approve`, displayed as “自动审批” in the host menu), but keep a standard preset selected initially. It is different from the host's experimental Auto review (`auto`).
3. In the isolated environment, read the data-use notice, review any [upgrade changes](<docs/user-reference.en.md#migration>), and check the reviewer and coverage. If you turned approval off, go to **Approval scope and rules**, set **Automatic approval mode** back to **Check rules and review with a model** (`mode=rules`), and save. See [reading network shares](<docs/user-reference.en.md#shared-drive-reads>) before enabling share access.
4. Create a session and choose **Auto approval** from the permission menu near the composer. Ask the assistant to summarize synthetic data in a new file you authorize outside the workspace but inside the isolated test directory. Confirm that this triggers an escalation request. Check the final decision in **Review records**, then verify that the file exists and its contents are correct. Writing inside the workspace may need no approval.

Host interface packages must match the target RC and come from the same installation tree. Do not bypass version checks or install a separate, mismatched set of host interfaces.

## Use and human intervention

- By default, only sandbox escalations under `auto-approve` are handled. Full-access operations that do not trigger approval are outside protection. A headless session using `workspace-write` is not covered by default; add that preset only if you intend to test it in isolation. See [coverage](<docs/user-reference.en.md#coverage>).
- Reviewer selection follows session choice → acting-model mapping → global default. An empty global default makes a separate call to the acting assistant's model, not a self-review inside its session.
- Main and forked sessions show a human card during review by default. A timely Reject or Allow once can win the race. `fallback=ask` separately enables manual decisions after unsuccessful review; it cannot intercept an automatic allow. Covered delegated agents have no human fallback.
- **A recommendation to allow is not final approval.** Expand the action in **Review records** and check **Final approval outcome** first. If **Decision made by** says **Rule check**, read **Reason for the rule decision**. The **Rationale** below may only explain why the model recommended approval. See [permission checks](<docs/user-reference.en.md#permission-check>).
- **If the assistant asks again, check what would change.** The notice may omit checks the reviewer suggested. Ask the assistant to investigate within the current scope before granting additional access. See [how to assess a follow-up request](<docs/user-reference.en.md#denial-help>).
- **Sending a message is not an emergency stop.** Chat after DSH receives a request does not change that review. Reject on a card that still accepts answers, or cancel the original tool request through DSH and check the result. Closing, refreshing, or disconnecting does not cancel approval.
- Edits are drafts until saved. Failed saves retain drafts; leaving the page discards unsaved changes. Per-field reset also needs Save. See [settings](<docs/user-reference.en.md#settings>) and [results](<docs/user-reference.en.md#results>).

## Disabling, removal, and data

Set **Automatic approval mode** to **Leave approvals to DSH** (`mode=off`), save, handle in-flight requests, and switch default and active sessions to standard presets before disabling or uninstalling. The plugin does not clean user YAML automatically. Host-saved `auto-approve` entries and plugin data may remain. Removing a preset while leaving it selected as the default can make permission settings unreadable; see [removal and recovery](<docs/user-reference.en.md#uninstall>).

Both disk-retention dimensions currently default to `0`, meaning automatic cleanup is disabled. **Records keep growing.** The read-back window is not a disk limit, and reducing capture does not delete old records. Back up and configure retention to suit privacy and storage needs; see [evidence and records](<docs/user-reference.en.md#evidence-records>).

## User documentation

- [Complete user reference](<docs/user-reference.en.md>): installation, migration, every field, models, records, and troubleshooting.
- [Changelog](<CHANGELOG.en.md>): changes and upgrade actions.
- [Current issues (Chinese)](<docs/issues.md>): confirmed defects, unverified scope, and completion conditions.

## License

The project uses the [MIT license](<LICENSE>). Some review templates, refusal instructions, and policies come from or are adapted from OpenAI Codex. See [third-party notices](<NOTICE>) and the [Apache-2.0 license](<LICENSES/Apache-2.0.txt>).
