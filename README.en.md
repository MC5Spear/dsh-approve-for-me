# dsh-approve-for-me

[中文](<README.md>) · [User reference](<docs/user-reference.en.md>) · [Changelog](<CHANGELOG.en.md>) · [Known issues (Chinese)](<docs/issues.md>)

Let an independent review model handle permission escalations in DeepSeek Harness (DSH) while keeping the workspace sandbox active. When the assistant requests an action outside the workspace sandbox, the plugin checks mandatory danger rules first, then asks the review model to decide based on your instructions, conversation context, and actual arguments—without forcing you to watch every prompt or switch the whole session to full access.

| Plugin version | Supported DSH versions | Node.js |
| --- | --- | --- |
| `0.3.0-alpha.23+dsh.0.3.0-rc` | `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5` | Node 24 from `24.22.3`, or `26.13.1` and later |

One package covers all five DSH `0.3.0-rc` releases above. This is an alpha prerelease; try one harmless task first to confirm it works as expected.

Before updating from an older build, finish active tasks, turn off automatic approval in settings, and back up settings and records. See [upgrade changes](<docs/user-reference.en.md#migration>).

<a id="install-web"></a>
## Install and enable

Install directly from GitHub using the prerelease tag for this build (switching to the new tag on future alpha updates updates in place, whereas reusing a moving branch name makes DSH report the plugin as already installed):

- **Interface:** Open **Plugins** → **Add plugin**, paste the address below into **Package name or address**, click **Install**, then **Enable now**:

```text
github:MC5Spear/dsh-approve-for-me#v0.3.0-alpha.23
```

- **CLI** (using the `web` profile as an example):

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#v0.3.0-alpha.23
```

To track the alpha branch on a first install, or to install a local `.tgz` archive instead:

```powershell
# Track the alpha branch (for later updates, use a new version tag or commit hash)
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.3.0-alpha

# Install a local .tgz archive (or build one from the source root with npm pack --ignore-scripts)
dsh plugin --profile web add --ignore-scripts --save-exact "<absolute path to the archive>"
```

Restart DSH safely as prompted and reload the page. You are ready once the settings page appears under **Plugins → Installed** and **Auto approval** (`自动审批`) appears in the permission menu below the input in a new session. If an older saved permissions table hides the option, use the button at the top of plugin settings to add it (see [older permissions table handling](<docs/user-reference.en.md#restore-preset>)).

## Quick start

1. **Pick a review model:** Open **Core settings** in this plugin’s details page and choose a **default review model** (leaving it blank calls the acting model independently). During review, the plugin sends the commands, relevant conversation, and needed file contents to the selected model service, so pick a service suitable for your project data. Choose whether unapproved requests are denied directly or handed to you.
2. **Select the Auto approval permission level:** Start a new session and choose **Auto approval** (`auto-approve` / 「自动审批」) in the permission menu below the message box (alongside standard permission levels such as read-only, workspace-write, and full access—not a top-bar chat mode, and not the official `auto` preset). You can override the reviewer or reasoning effort per session from the **Review model** menu next to the input.
3. **Run your first approval:** Pick an empty test folder outside your workspace and send the assistant a request like:

> Write `hello auto-approve` to `<test folder outside workspace>/hello.txt`. If blocked by the sandbox, request a single permission escalation as usual.

When the assistant requests escalation, a compact bar appears above the input; the review model checks your instruction and arguments, approves once, and the file is created.

You will see three views during everyday use:

| View | What it means and what you can do |
| --- | --- |
| **Compact status bar** | Queued or reviewing—**no action needed**; choose **Inspect / Take over** to expand and decide early |
| **Yellow “Your decision needed” card** | Shown when manual fallback is on and AI did not approve; review the reason and timer, then click **Allow once** or **Reject** |
| **Review records tab** | Filter by **All / Denied & failed / Manual** to inspect rationales, full commands, timing, and token usage |

## Common settings

Settings are organized into four groups and work out of the box (all 27 fields are listed in [all configuration](<docs/user-reference.en.md#configuration>)):

- **Safety & appearance:** Choose deletion-rule strictness (strict literal paths by default, or experimental mode that lets the model judge single-file temporary variables), toggle read-only [network shares](<docs/user-reference.en.md#shared-drive-reads>) (off by default), and pick compact or expanded review cards.
- **Concurrency & model rules:** Global concurrent reviews default to 4 (blank means unlimited) with per-task serial ordering by default; match review models by acting model or rate-limit individual models.
- **Records, language & notices:** Choose UI/rationale language, record capture level, and ended-session disk retention limits (summaries saved without automatic cleanup by default).

## Quick troubleshooting

- **Re-enabling after disabling has no effect:** The DSH plugin details page has two independent switches—the top package switch and the **Included components** switch below. Make sure the lower component switch is also on; if DSH restarted while the plugin was disabled, restart DSH once more as prompted on the page.

More guides: [Model selection & recovery](<docs/user-reference.en.md#models>) · [Troubleshooting](<docs/user-reference.en.md#troubleshooting>) · [Disable & uninstall](<docs/user-reference.en.md#uninstall>)

## Project and license

This is an independently maintained third-party DSH plugin, not affiliated with DeepSeek. Please report bugs or security issues on [GitHub Issues](<https://github.com/MC5Spear/dsh-approve-for-me/issues>) (remove keys, private paths, and raw session text first). External pull requests are not accepted. AI contributors include `gpt-6.1-sol`, `gpt-6.3-astra`, `kimi k3`, `glm-5.3`, `glm-5.4`, `deepseek-v4.1-flash`, and `Gemini Neon`.

[MIT license](<LICENSE>) · [Third-party notices](<NOTICE>) · [Apache-2.0 license](<LICENSES/Apache-2.0.txt>) · [Documentation principles (Chinese)](<docs/documentation-principles.md>)
