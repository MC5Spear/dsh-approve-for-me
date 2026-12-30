# dsh-approve-for-me

[中文](<README.md>) · [User reference](<docs/user-reference.en.md>) · [Changelog](<CHANGELOG.en.md>) · [Known issues (Chinese)](<docs/issues.md>)

Let an independent review model handle sandbox escalation requests in DeepSeek Harness (DSH) while keeping the workspace sandbox in place. Whenever the assistant requests extra access outside the workspace, the plugin checks built-in safety rules and your access limit first, then asks the review model to decide based on your instructions, conversation context, and exact arguments—so you neither have to watch every prompt nor switch the whole session to full access.

When using DSH’s built-in Computer Use (CUA), you can also opt in to [visual auto approval](<docs/user-reference.en.md#visual-approval>) so an image-capable model reviews clicks, typing, and other desktop actions against window screenshots.

| Plugin version | Supported DSH versions | Node.js |
| --- | --- | --- |
| `1.0.1+dsh.0.4.0` | `0.4.0-rc.1`, `0.4.0-rc.2` (`>=0.4.0-rc.1 <0.5.0`) | Node 24 from `24.22.3`, or `26.13.1` and later |

One package covers both DSH `0.4.0-rc.1` and `0.4.0-rc.2` (see [verification notes (Chinese)](<docs/verification.md>) for Windows test coverage). If you are upgrading from `0.2.x` or `0.3.0`, removed legacy settings are not migrated automatically—finish active tasks and back up your profile first (see [upgrade steps](<docs/user-reference.en.md#migration>)).

In DSH Web, choose the **Access mode** in the chat bar depending on how you want approvals handled:

| Access mode | Who decides |
| --- | --- |
| **Auto approval** (this plugin, `auto-approve`) | Keeps the workspace sandbox and reviews each escalation individually; also reviews computer use when visual auto approval is turned on. |
| **Auto review** (DSH experiment, `auto`) | DSH reviews each tool call before running it with full access; this plugin stays out of the loop. |
| **Workspace Write** | Uses DSH’s native approval flow. Choose this whenever you want the final say on every escalation. |

<a id="install-web"></a>
## Install and enable

Installing directly from GitHub via the release tag is recommended—on future updates, switching to the new tag updates in place instead of hitting DSH’s “already installed” check for a moving branch name:

- **In the DSH interface:** Open **Plugins** in the left sidebar → click **Add plugin**, paste the address below, install, and enable:

```text
github:MC5Spear/dsh-approve-for-me#v1.0.1
```

- **From the CLI** (using the `web` profile as an example):

```powershell
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#v1.0.1
```

To follow the latest commits on the default branch on a first install, or to install a local `.tgz` archive instead:

```powershell
# Track the default branch (for later updates, prefer a version tag)
dsh plugin --profile web add github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.4.0

# Install a local .tgz archive (or build one from source with npm pack --ignore-scripts)
dsh plugin --profile web add --ignore-scripts --save-exact "<absolute path to archive>"
```

Reload or restart DSH as prompted and refresh the browser. Once **Auto approval** (with its shield icon) appears under **Plugins → Installed** and **Auto approval** (displayed as `自动审批` in the Chinese UI, `auto-approve`) shows up in the chat bar’s access mode menu, you are ready to go. If the mode is missing from the menu, use **Add Auto approval** at the top of the plugin settings page (see [restore access mode](<docs/user-reference.en.md#restore-preset>)).

## Quick start

1. **Choose a review model:** Open **Auto approval → Settings → Core settings**. You can pick a **Default review model** or leave it blank to make a separate call to the session’s execution model. Choose a provider appropriate for your project data (see [what the reviewer receives](<docs/user-reference.en.md#privacy>)). You can also change **When AI doesn’t approve** from **Deny** to **Ask me**.
2. **Switch to Auto approval:** Start a conversation, click the current access mode in the chat bar, and select **Auto approval**. A `✦` button appears next to it so you can override the reviewer or reasoning effort for that session anytime.
3. **Try your first approval:** Prepare an empty test folder outside your workspace and send the assistant a request like:

> Write `hello auto-approve` to `<test folder outside workspace>/hello.txt`. If blocked by the sandbox, request a one-time escalation as usual.

Once the assistant requests extra access, a status bar appears above the input; the reviewer checks your instructions and path, approves once, and the file is written. If you change your mind while a review is running, send a follow-up message in the main conversation to refine or cancel authorization—the plugin automatically restarts active reviews (including queued subagent requests) with your latest instructions.

During everyday use you will see three views:

| View | What you see and what you can do |
| --- | --- |
| **Compact status bar** | Shows queue status and request reason while reviewing—**no action needed**; click **View / Take over** to inspect and decide early |
| **Yellow “Your decision is needed” card** | Appears when **Ask me** is enabled and AI did not approve; shows the reason, advice, and a 5-minute countdown (auto-denies on expiry) with **+3 min** and **Pause / Resume** controls |
| **Review history tab** | At the top of the conversation (or under **…** on narrow screens), filter by **All / Rejections and errors / Manual only** to inspect full rationales, actions, timing, and token usage |

> Requests that hit built-in safety rules, exceed **Maximum access**, or come from unapproved subagents are always denied immediately without waiting for manual review.

## Visual auto approval (optional)

By default, you confirm app access and system keyboard/mouse permissions yourself in DSH’s Computer Use (CUA). To let an image-capable reviewer assist inside **Auto approval** sessions, expand **Visual auto approval (CUA)** in plugin settings:

1. Check **Visual reviewer** to verify image input is enabled (if your regular reviewer is text-only, select **If reviewer can’t see images** or **Prefer visual model** and pick an image-capable model).
2. Choose how often to review and save:
   - **Batch (recommended):** Reviews the whole script alongside a screenshot of the target window before the first click or input; subsequent steps in the same window within that script run smoothly without extra prompts, while switching to a new window triggers a separate review.
   - **Per action:** Reviews every click, keystroke, or drag individually—useful when every step matters, at the cost of higher latency and token usage.

When enabled, screenshots of the target window are sent to your chosen visual model provider, so use it only for windows whose contents you are comfortable sharing; granted app and input permissions apply only to the current session. If a compatible **Visual Weave** plugin is also installed, you can optionally enable its switch so the reviewer can zoom into or measure details on the submitted screenshot. See [visual auto approval details](<docs/user-reference.en.md#visual-approval>).

## Common settings

All [25 settings](<docs/user-reference.en.md#configuration>) are organized into five groups and take effect immediately on save without a restart:

- **Core settings:** Toggle takeover, default review model and effort, **Deny** vs **Ask me** fallback, manual decision time limit (5 minutes by default, or unlimited) and click increment, plus review time limit.
- **Scope and display:** Compact vs expanded review cards, subagent escalation coverage, read-only network share access (off by default), and maximum access limit.
- **Visual auto approval (CUA):** Switch between Session, Batch, and Per action, configure the visual model policy, and optionally enable Visual Weave screenshot inspection.
- **Concurrency and model rules:** Global review limit (4 by default, blank for unlimited), per-task serial ordering by default (prioritizing the main session ahead of queued subagents), reviewer matching by execution model, and per-model rate caps.
- **Records, language and notifications:** Interface and review language, assistant notices, record capture level (**Summary** by default; **Full details** also keeps visual previews), and completed-session retention limit.

More guides: [Model selection & priority](<docs/user-reference.en.md#models>) · [Troubleshooting](<docs/user-reference.en.md#troubleshooting>) · [Disable & uninstall](<docs/user-reference.en.md#uninstall>)

## Project and license

This is an independently maintained third-party DSH plugin, not affiliated with DeepSeek. Please report bugs or ideas on [GitHub Issues](<https://github.com/MC5Spear/dsh-approve-for-me/issues>) (remove keys, private paths, and raw session text before posting). External pull requests are not accepted. AI contributors include `gpt-6.1-sol`, `gpt-6.3-astra`, `kimi k3`, `glm-5.3`, `glm-5.4`, `deepseek-v4.1-flash`, and `Gemini Neon`.

[MIT license](<LICENSE>) · [Third-party notices](<NOTICE>) · [Apache-2.0 license](<LICENSES/Apache-2.0.txt>) · [Documentation principles (Chinese)](<docs/documentation-principles.md>)
