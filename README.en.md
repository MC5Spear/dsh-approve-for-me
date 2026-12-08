# dsh-approve-for-me

[中文](<README.md>) · English

dsh-approve-for-me is an automatic approval plugin for DeepSeek Harness (DSH). When the acting assistant requests broader sandbox permissions, the plugin checks mandatory denial rules, then calls an independent model to assess whether this operation serves the user's task, what it would do, and whether to allow it.

The host sandbox remains in place. Each approval covers one operation only. This is a third-party community plugin, unaffiliated with DeepSeek.

## Current version and scope

| Component | Requirement |
| --- | --- |
| Plugin | `0.2.2-alpha.6+dsh.0.2.1-rc` |
| DSH compatibility | The `0.2.1-rc` line declares `0.2.1-rc.1` through `0.2.1-rc.5`; this does not mean workflows have been verified on all five versions |
| Node.js | Requires `>=20` and must also meet the target DSH runtime requirements |

**This alpha is for isolated testing on Windows only. Do not upgrade an everyday installation.** The new **Allow automatic approval to read network shares** setting is off by default. On Windows, it controls the reviewer’s own share lookups, not what DSH loads into the conversation. **On other platforms, the reviewer can still read mounted network directories and send relevant content to the review model even when the setting shows Off.** See [current issues (Chinese)](<docs/issues.md>) for other limitations.

This release removes tool-name filtering and custom text denial rules. All tools that request an escalation within the plugin’s coverage are eligible for review. An action once blocked by a custom text rule may now be allowed by the model. The mandatory H1–H3 checks remain active. If either retired setting has a nonempty value, review and accept each affected choice; DSH handles approvals until acceptance.

## Before enabling: where information goes

Automatic review sends the commands, relevant conversations, and file contents needed for its decision to the selected review model service. **The plugin no longer redacts this material before sending it. It may include private information, passwords, or keys.** Investigation may read related paths outside the workspace when DSH permits it. Choose a model service suitable for that data, and restrict the files, processes, and networks the reviewer can reach before enabling it. Changing sessions or data directories alone is not isolation. See [usage limits](<docs/user-reference.en.md#known-issues>) for investigation behavior and unverified conditions.

The plugin reads old model-concurrency rows without changing their limits. While any required upgrade choices remain unconfirmed, DSH continues handling approvals; look for Open plugin settings in the session. Settings explain the effect of changed legacy choices and let you decide later. After acceptance, the list of changes is removed. See [migration](<docs/user-reference.en.md#migration>).

Audit, notices, and records remain separate outputs with their own sensitive-content processing, which cannot identify every secret. Records default to summaries, not full prompts or model responses. Check data-directory permissions before enabling full capture. Review calls may be billed; investigation and retries increase usage.

## Installation

In an isolated Windows environment, use the commands below to install from the [GitHub alpha branch](<https://github.com/MC5Spear/dsh-approve-for-me/tree/adapt/dsh-0.2.1-alpha>). The earlier build with the same version number has no network-share setting. Record the installed commit or archive checksum instead of relying on the version number alone.

Before installing or updating:

1. If already installed, save `mode=off` and switch the default and active-session permission presets to a standard preset such as `workspace-write`.
2. Wait for tasks to finish or stop them safely. Back up user configuration and needed records. The restart interrupts running work; restart service deployments from a management terminal outside the service process tree.
3. Confirm the target profile, Git, and pnpm. Check pnpm with `corepack pnpm --version`. The example uses profile `web`.

<a id="install-web"></a>
### Install in DSH Web

To update a third-party plugin, [disable it and back up its configuration and records](<docs/user-reference.en.md#uninstall>), then uninstall the old version through DSH without manually deleting its data.

1. Open **Plugins** → **Add plugin**, or choose **Install a third-party plugin**.
2. Paste `github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha` into **Package name or address** and install it.
3. If DSH asks you to reload or restart, finish or safely stop running tasks first. Keep a standard preset and leave automatic approval off while checking the version.

### Install from the command line

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1-alpha
```

Restart DSH safely, then reload the page. See [installation reference](<docs/user-reference.en.md#installation>) for source directories, local packaging, pinned revisions, and troubleshooting. This version no longer requires a plugin-owned `koffi` dependency or install-script permission. Do not install another native component to resolve an old warning.

### Confirm loading and try it safely

1. Open Plugins → Installed → `dsh-approve-for-me`. Check the full version and settings form.
2. Find the plugin's Auto approval preset (`auto-approve`, displayed as “自动审批” in the host menu), but keep a standard preset selected initially. It is different from the host's experimental Auto review (`auto`).
3. Read the data-use notice, choose a review model and approval scope, then save. If the reviewer needs to look up shared files, see [reading network shares](<docs/user-reference.en.md#shared-drive-reads>) before turning it on.
4. To try approvals, use synthetic data in an environment that limits what the review process can read. Check the decision, actual model, review record, and tool result. A new session or test directory alone does not hide other processes from the host. If you cannot isolate the environment, check loading and settings with automatic takeover off.

Host interface packages must match the target RC and come from the same installation tree. Do not bypass version checks or install a separate, mismatched set of host interfaces.

## Use and human intervention

- By default, only sandbox escalations under `auto-approve` are handled. Full-access operations that do not trigger approval are outside protection. A headless session using `workspace-write` is not covered by default; add that preset only if you intend to test it in isolation. See [coverage](<docs/user-reference.en.md#coverage>).
- Reviewer selection follows session choice → acting-model mapping → global default. An empty global default makes a separate call to the acting assistant's model, not a self-review inside its session.
- Main and forked sessions show a human card during review by default. A timely Reject or Allow once can win the race. `fallback=ask` separately enables manual decisions after unsuccessful review; it cannot intercept an automatic allow. Covered delegated agents have no human fallback.
- Initial review material is limited to what was in scope when DSH received the request. Later messages do not trigger another review. If the request-time position cannot be verified, the reviewer reports the missing history rather than filling it with later messages. For a new restriction to apply to later requests, DSH must first process it into the task context. **Sending a message is not an emergency stop.** Reject on a still-answerable card, or cancel the original request through the host and confirm the result. Closing or refreshing a page, or disconnecting, does not cancel server-side approval.
- H1–H3 inspect command text, including some wrappers and quoted explanatory text. These checks cannot be disabled separately. Remove an incidental phrase or choose a materially safer operation before requesting again; do not use equivalent syntax to achieve the same dangerous result.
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
