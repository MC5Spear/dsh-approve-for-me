# dsh-approve-for-me

[中文](<README.md>) · English

dsh-approve-for-me is an automatic approval plugin for DeepSeek Harness (DSH). When the acting assistant requests broader sandbox permissions, the plugin checks mandatory denial rules, then calls an independent model to assess whether this operation serves the user's task, what it would do, and whether to allow it.

The host sandbox remains in place. Each approval covers one operation only. This is a third-party community plugin, unaffiliated with DeepSeek.

## Current version and scope

| Component | Requirement |
| --- | --- |
| Plugin | `0.2.2-alpha.4+dsh.0.2.1-rc` |
| DSH compatibility line | `0.2.1-rc`: declares `0.2.1-rc.1` through `0.2.1-rc.5`. Loading has been checked on all five; workflow evidence is limited to rc.5 samples |
| Node.js | Plugin declaration: `>=20`; the target DSH runtime requirements also apply |
| Local investigation | File inspection and read-only process status remain available. The plugin does not fetch process startup arguments or offer a Git status query |

**This build is for alpha testing only and has not passed stable acceptance.** The conversation composer no longer shows the data-use explanation, which remains in plugin settings. Legacy model concurrency settings still work without changing their limits or rewriting the configuration. On Windows, file inspection can still follow links to the network. Use synthetic data in an isolated environment; for other work, use a standard preset outside the plugin’s approval scope. See [current issues (Chinese)](<docs/issues.md>).

This version rebuilds the approval core. Persistent task authorization no longer expires at technical turn boundaries. Investigation shares a default 180-second overall deadline, with at most an initial attempt and one retry. Plugin-side review-data redaction, per-request raw-text send confirmation, sensitive-name file blacklists, separate tool-round limits, uniform per-tool deadlines, and cumulative-error cooldown are removed. The H1–H3 mandatory checks remain active.

## Before enabling: where information goes

Automatic review sends the commands, relevant conversations, and file contents needed for its decision to the actual selected review model service. **The plugin no longer redacts this material before sending it. It may include private information, passwords, or keys.** Investigation may read related paths outside the workspace when the host permits it. Choose a suitable provider and control the host's readable data before enabling review.

When an upgrade detects incompatible legacy data or usage choices, review the effect of each change. General consent to send review data does not waive usage limits. Accept changes in settings, or have a deployment administrator list confirmed legacy fields in `migration.acceptedChoices`. The page still omits the effects of removing some older limits. If a change cannot be confirmed, keep the older version or leave approvals to the host. See [migration](<docs/user-reference.en.md#migration>).

Audit, notices, and records remain separate outputs with their own sensitive-content processing, which cannot identify every secret. Records default to summaries, not full prompts or model responses. Check data-directory permissions before enabling full capture. Review calls may be billed; investigation and retries increase usage.

## Installation

The public source is the [GitHub alpha branch](<https://github.com/MC5Spear/dsh-approve-for-me/tree/adapt/dsh-0.2.1-alpha>). Both the Web interface and the command line install from this branch. The branch can advance; record the installed revision or archive checksum. If you keep an older build, refer to the documentation at the installed commit. Do not assume a matching tag or Release attachment exists.

Before installing or updating:

1. If already installed, save `mode=off` and switch the default and active-session permission presets to a standard preset such as `workspace-write`.
2. Wait for tasks to finish or stop them safely. Back up user configuration and needed records. The restart interrupts running work; restart service deployments from a management terminal outside the service process tree.
3. Make sure the machine running DSH can reach GitHub and the dependency registry, and has Git and pnpm available. Check pnpm with `corepack pnpm --version`.

<a id="install-web"></a>
### Install in DSH Web

Follow the steps below for a first installation. To update a third-party plugin, DSH Web requires uninstalling the old version and then installing the new one. Follow [disabling and removal](<docs/user-reference.en.md#uninstall>) to back up and keep your configuration and records. Skip manual cleanup, uninstall the old version, then follow the steps below.

1. Open **Plugins** in the sidebar and click **Add plugin**, or choose **Install a third-party plugin** from the adjacent menu.
2. Paste the full address below into **Package name or address**, then click **Install**.

   ```text
   github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha
   ```

3. When installation finishes, click **Enable now** if it appears. If DSH prompts you to reload or restart, wait for running tasks to finish or stop them safely before following the prompt.
4. Open `dsh-approve-for-me` under **Plugins** → **Installed** and check the version and settings as described below. Enabling the plugin does not require switching sessions to the Auto approval preset. Keep a standard permission preset selected for these checks.

### Install from the command line

The example uses profile `web`. Replace `web` if the instance uses a different profile.

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha
```

Restart DSH safely, then reload the page. See [installation reference](<docs/user-reference.en.md#installation>) for source directories, local packaging, pinned revisions, and troubleshooting. This version no longer requires a plugin-owned `koffi` dependency or install-script permission. Do not install another native component to resolve an old warning.

### Confirm loading and try it safely

1. Open Plugins → Installed → `dsh-approve-for-me`. Check the full version and settings form.
2. Find the plugin's Auto approval preset (`auto-approve`, displayed as “自动审批” in the host menu), but keep a standard preset selected initially. It is different from the host's experimental Auto review (`auto`).
3. Read the information-use notice, migration status, and current issues. Choose a usable reviewer and coverage, then save.
4. To try approvals, use synthetic data in an environment that limits what the review process can read. Check the decision, actual model, review record, and tool result. A new session or test directory alone does not hide other processes from the host. If you cannot isolate the environment, check loading and settings with automatic takeover off.

Host interface packages must match the target RC and come from the same installation tree. Do not bypass version checks or install a separate, mismatched set of host interfaces.

## Use and human intervention

- By default, only sandbox escalations under `auto-approve` are handled. `tools=[]` covers all escalation tools within that scope. Full-access operations that do not trigger approval are outside protection.
- Reviewer selection follows session choice → acting-model mapping → global default. An empty global default makes a separate call to the acting assistant's model, not a self-review inside its session.
- Main and forked sessions show a human card during review by default. A timely Reject or Allow once can win the race. `fallback=ask` separately enables manual decisions after unsuccessful review; it cannot intercept an automatic allow. Covered delegated agents have no human fallback.
- Before adopting an allow, the plugin checks relevant new input. If it cannot finish, it does not reuse the earlier allow; this can stop otherwise authorized work in a busy session. **Sending a message is not an emergency stop.** Reject on a still-answerable card, or cancel the original request through the host and confirm the result. Closing or refreshing a page, or disconnecting, does not cancel server-side approval.
- H1–H3 inspect command text, including some wrappers and quoted explanatory text. Clearing `denyPatterns` cannot disable them. Remove an incidental phrase or choose a materially safer operation before requesting again; do not use equivalent syntax to achieve the same dangerous result.
- Edits are drafts until saved. Failed saves retain drafts; leaving the page discards unsaved changes. Per-field reset also needs Save. See [settings](<docs/user-reference.en.md#settings>) and [results](<docs/user-reference.en.md#results>).

## Disabling, removal, and data

Save `mode=off`, handle in-flight requests, and switch default and active sessions to standard presets before disabling or uninstalling. The plugin does not clean user YAML automatically. Host-saved `auto-approve` entries and plugin data may remain. Removing a preset while leaving it selected as the default can make permission settings unreadable; see [removal and recovery](<docs/user-reference.en.md#uninstall>).

Both disk-retention dimensions currently default to `0`, meaning automatic cleanup is disabled. **Records keep growing.** The read-back window is not a disk limit, and reducing capture does not delete old records. Back up and configure retention to suit privacy and storage needs; see [evidence and records](<docs/user-reference.en.md#evidence-records>).

## User documentation

- [Complete user reference](<docs/user-reference.en.md>): installation, migration, every field, models, records, and troubleshooting.
- [Changelog](<CHANGELOG.en.md>): changes and upgrade actions.
- [Current issues (Chinese)](<docs/issues.md>): confirmed defects, unverified scope, and completion conditions.

## License

The project uses the [MIT license](<LICENSE>). Some review templates, refusal instructions, and policies come from or are adapted from OpenAI Codex. See [third-party notices](<NOTICE>) and the [Apache-2.0 license](<LICENSES/Apache-2.0.txt>).
