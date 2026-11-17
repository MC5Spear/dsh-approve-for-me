# dsh-approve-for-me

[中文](<README.md>) · English

dsh-approve-for-me is an automatic approval plugin for DeepSeek Harness (DSH). When the acting Agent requests broader sandbox permissions, the plugin calls a model to assess the operation's risk and the user's authorization. Eligible operations can be approved without asking the user each time.

Review runs independently of the acting Agent's session, with read-only tools available to check local evidence. The plugin preserves DSH's sandbox restrictions, and each approval applies to one operation only.

This is a third-party community plugin, unaffiliated with DeepSeek.

## Compatibility

The current source candidate has not passed stable acceptance and remains unpublished. The planned `adapt/dsh-0.2.1-alpha` channel has not been pushed. Alpha delivery is paused because, after recovery from a history-redaction failure, a failure placeholder held by an older reference can be mistaken for complete user text and registered as an allow basis. Do not use this candidate for everyday automatic approval. Before installing, read [known issues and verification gaps (Chinese)](<docs/issues.md>) at the exact installed commit. The unsuffixed branch commands below address an existing remote channel, not this unpublished candidate; the English safety details needed for use are provided below and in the English user reference.

| Component | Current requirement |
| --- | --- |
| Plugin version | `0.2.2+dsh.0.2.1-rc` |
| DSH compatibility line | `0.2.1-rc`; package declarations accept `0.2.1-rc.1`, `0.2.1-rc.2`, `0.2.1-rc.3`, `0.2.1-rc.4`, and `0.2.1-rc.5` |
| Node.js | The plugin declares `>=20`; the target DSH runtime requirements must also be met |
| Local file evidence | Currently uses a Windows restricted reader; other platforms cannot retrieve local content |

DSH supplies the two host interface packages, `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-typert-protocol`. Both must match its RC version and come from the same DSH installation; do not install a separate, mismatched copy for the plugin. See the [user reference](<docs/user-reference.en.md#known-issues>) for runtime conditions and platform limits on local evidence.

## Installation

Install directly from the `adapt/dsh-0.2.1` branch of the [GitHub repository](https://github.com/MC5Spear/dsh-approve-for-me) by default. No manual clone or local packaging is needed. Check the plugin and DSH versions above before installing.

Before installing:

1. If the plugin is already installed, set Mode to “Do not take over” (`mode=off`) in its settings and save. Switch the host default permission preset and active sessions to a standard preset, such as Workspace write.
2. Wait for host tasks to finish or stop them safely. The restart after installation interrupts running work. For a service deployment, restart from a management terminal outside the service's process tree.

The host installation channel needs pnpm. Check with `corepack pnpm --version`. If unavailable, ask the deployment administrator to prepare pnpm for that host first.

First confirm the target DSH profile: the named deployment configuration loaded by that instance. Check its startup command or ask the deployment administrator. The example uses `web`; replace it if the target uses another profile.

Ensure Git and pnpm are available and the machine can access GitHub and the dependency registry, then run:

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.2.1
```

Restart DSH safely after installation, then reload the page. For source-directory installation or a locally created `.tgz` as alternatives, see the [installation reference](<docs/user-reference.en.md#installation>).

### First checks

1. Open `dsh-approve-for-me` under Plugins → Installed and verify its full version.
2. Confirm that the details page has a settings form.
3. Find “自动审批” (`auto-approve`) in the session permission list. This is the plugin's Auto approval preset, not the host's experimental “Auto review” (`auto`). Keep a standard preset selected.
4. Check that an ordinary session works. If settings or presets are missing, follow [troubleshooting](<docs/user-reference.en.md#troubleshooting>); do not widen version requirements to force loading.

An installation command succeeding does not establish that automatic approval is active. Complete the setup under “Settings and use” below, then confirm approval and records with a harmless escalation.

## Before enabling

- The plugin handles sandbox-escalation requests only for selected sessions and tools; this is called takeover below. Full-access operations that do not trigger approval are outside its protection.
- An approval covers one operation only. Repeating the same command still needs a valid approval for that new operation.
- The authorization material for a request is fixed when it gets an execution slot and review starts. Messages, corrections, or revocations sent afterwards do not change that decision; queuing a message is not an emergency stop. To stop an unsettled approval, select Reject on a visible card in time, or use a host action that actually cancels the original request. Keep operations requiring a human decision every time outside automatic approval: `fallback=ask` does not intercept a model allow (see [results and new requests](<docs/user-reference.en.md#results>)).
- Models can misjudge risk or be affected by prompt injection. Keep the sandbox, back up important data, and narrow the covered tools, permission presets, and escalation ceiling to the task.
- Default redaction replaces transcript rows or action entries meeting its password-boundary ambiguity criteria with safe placeholders; rereading cannot recover ambiguous text. Transient execution failures can be retried within the remaining budget, but older history references can currently misuse delivery records from another reference, making a failure placeholder eligible as an allow basis. Do not rely on this candidate's original-text integrity checks for continued automatic approval. Stop takeover, confirm in-flight requests have ended or been safely cancelled, then use a standard host flow with an actual human answerer. See [redaction limits and handling](<docs/user-reference.en.md#redaction-defaults>).
- Local `grep` redacts the whole file body before matching and applies the same list to displayed match paths. A redaction failure fails a single-file search; a directory search skips the affected candidate and reports incompleteness. Success or no matches does not establish that every file was searched. Redaction recognizes limited forms, so keep real secrets out of evidence material. See [local evidence limits](<docs/user-reference.en.md#local-path-limits>).
- Interpreter reminders help the reviewer check a command; they do not prove it is safe. For destructive commands involving variable assignments, nested interpreters, or continuation after errors, neither a reminder nor a model allow establishes the target. For human review, use a host preset outside plugin takeover with an `ask` policy and a human response channel; see [interpreter reminders](<docs/user-reference.en.md#interpreter-hints>).
- Arguments, file contents, and tool results are evidence, not authorization by themselves. State the intended targets and permitted side effects explicitly.
- Built-in dangerous-command checks run whenever takeover applies. Clearing custom `denyPatterns` does not disable them. Timeouts, unavailable models, and unusable conclusions reject by default. See [results and new requests](<docs/user-reference.en.md#results>).
- Review makes additional model calls that may be billed by the provider. Tool rounds and internal retries increase usage. Read-only checks can send local files and related session text to that provider. Redaction can miss secrets; check storage permissions before enabling full-text records. Subsequent full-text writes now read the current configuration owner's redaction list, but consecutive real-host reloads remain unverified. Existing records are not retroactively redacted. See [record-redaction limits](<docs/user-reference.en.md#trace-redaction-limits>) for checks before and after a list change.
- Writes, deletions, network access, and most commands require an actual history query first. After querying, an operation explicitly rated low or medium risk may be allowed under the risk rules without a permission quote if no rule requires explicit authorization. Other operations requiring authorization evidence need admissible original text. Keeping cross-turn authorization off restricts adoption of older allowances, not this low/medium-risk path; applicable prohibitions, limits, and revocations still apply. Disabled or unavailable history prevents automatic approval for these actions; main sessions may use human fallback. See [authorization checks and limits](<docs/user-reference.en.md#71-what-the-reviewer-sees>).

## Settings and use

Open settings from the machine running DSH, using `127.0.0.1` or `localhost`. If a remote entry is read-only, use local management access.

1. Open Plugins → Installed → `dsh-approve-for-me`. Choose the default reviewer model, tools to cover, and highest permission the plugin may approve, then save.
2. Change Mode to “Rule check + LLM review” and save.
3. Select the “自动审批” (`auto-approve`) preset in a session that needs automatic approval. Installation does not make it the default.
4. Try a harmless operation that genuinely needs escalation. In the session's Review log, check the final outcome, reason, and actual model. Do not test checks with dangerous actions.

Failed saves retain the draft; leaving the page discards unsaved edits. Reset to default for one field also needs Save. See [settings and reset](<docs/user-reference.en.md#settings>).

Main sessions show an approval card during automatic review by default. Select Reject or Allow once to decide before the review finishes. To also hand an unsuccessful review to a human, set `fallback=ask`; otherwise it rejects by default. Delegated subagents have no human fallback channel while the plugin's takeover is in effect; sessions forked by the user retain human approval.

## Before disabling or uninstalling

Save Mode as “Do not take over” (`mode=off`), then switch the DSH default permission preset and sessions you want to keep using to standard presets. Back up configuration and needed records before disabling or removing the plugin.

The host may retain the “自动审批” (`auto-approve`) entry in user configuration. Its presence does not mean the plugin is still running. If the default preset is still Auto approval when its configuration entry is removed, permission settings may fail to load. Follow [disabling, removal, and recovery](<docs/user-reference.en.md#uninstall>).

## User documentation

| Task | Entry |
| --- | --- |
| Install, update, and confirm loading | [Installation reference](<docs/user-reference.en.md#installation>) |
| Settings, model selection, and every field | [Complete user reference](<docs/user-reference.en.md>) |
| Version changes and upgrade actions | [Changelog](<CHANGELOG.en.md>) |
| Understand results, false denials, or model errors | [Results and new requests](<docs/user-reference.en.md#results>) |
| Evidence, records, and privacy | [Evidence and records](<docs/user-reference.en.md#evidence-records>) |
| Troubleshoot, disable, remove, or recover | [Troubleshooting](<docs/user-reference.en.md#troubleshooting>) · [Removal and recovery](<docs/user-reference.en.md#uninstall>) |

## License

The project uses the MIT license; see [the license](<LICENSE>). Some review templates, rejection instructions, and policies come from or are adapted from OpenAI Codex. See [third-party notices](<NOTICE>) and the [Apache-2.0 license](<LICENSES/Apache-2.0.txt>) for attribution and licensing details.
