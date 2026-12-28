# dsh-approve-for-me

[中文](<README.md>) · [User reference](<docs/user-reference.en.md>) · [Changelog](<CHANGELOG.en.md>) · [Known issues (Chinese)](<docs/issues.md>)

**Auto approval** keeps the DeepSeek Harness (DSH) workspace sandbox in place and reviews requests for extra access. For example, if your assistant wants to write a build artifact outside the workspace, the reviewer checks the command and destination against your instructions. Approval lets that action run immediately. Each new escalation gets a separate review.

You can also turn on [visual auto approval](<docs/user-reference.en.md#visual-approval>) to let the reviewer check clicks, typing and other computer actions against window screenshots.

| Plugin version | DSH compatibility | Node.js |
| --- | --- | --- |
| `0.4.0-alpha.6+dsh.0.4.0` | `>=0.4.0-rc.1 <0.5.0` | `^24.22.3 \|\| >=26.13.1` |

If you use an earlier DSH preview, upgrade to a version in the range above first. See the [verification results (Chinese)](<docs/verification.md>) for test coverage on DSH Web `0.4.0-rc.1` for Windows.

In DSH Web, choose the **Access mode** in the chat bar according to who should handle approvals.

| Access mode | What gets reviewed |
| --- | --- |
| Auto approval (`自动审批`, this plugin, `auto-approve`) | By default, the plugin reviews sandbox escalations. It checks built-in safety rules and your access limit before making a separate review call. Visual auto approval is optional. |
| Auto review (DSH experiment, `auto`) | DSH reviews each tool call before it runs. Approved calls run with full access. DSH asks you to decide on denied calls. This plugin stays out of the process. |
| Workspace Write | DSH handles requests through its usual approval flow. Choose this mode if you need to confirm every escalation yourself. |

<a id="install-web"></a>
## Install for DSH Web

The GitHub branch for this build is not yet public. If you have this version’s source, run the PowerShell commands below from the source root. Check that `dsh` points to the intended installation and finish any active tasks first. Installation changes the `web` profile and may require a restart.

**Upgrading from an older version?** Switch back to Workspace Write and back up your settings and review history first. This version has [25 settings](<docs/user-reference.en.md#configuration>). Removed settings are not migrated automatically. Check the [upgrade steps](<docs/user-reference.en.md#migration>) before installing.

```powershell
node -p "require('./package.json').version"
```

Once the plugin version reads `0.4.0-alpha.6+dsh.0.4.0`, run the following commands. They save the archive in the system temporary directory. For future reinstalls, save a copy outside the repository before clearing that directory.

```powershell
$archive = npm pack --ignore-scripts --silent --pack-destination $env:TEMP
if ($LASTEXITCODE -ne 0) { throw 'npm pack failed' }
dsh plugin --profile web add --ignore-scripts --save-exact (Join-Path $env:TEMP $archive)
```

Once the [GitHub repository](<https://github.com/MC5Spear/dsh-approve-for-me>) publishes the `adapt/dsh-0.4.0` branch, you can also install directly from it. The branch can change, so record the commit or keep the archive to reproduce an installation.

```powershell
dsh plugin --profile web add --ignore-scripts github:MC5Spear/dsh-approve-for-me#adapt/dsh-0.4.0
```

Follow any DSH prompts to enable the plugin and restart if needed, then reload the page. Open **Plugins** and check that **Auto approval** has a **Settings** page. If the mode is missing from **Access mode**, use the prompt at the top of settings to [add it](<docs/user-reference.en.md#restore-preset>).

## Try a sandbox escalation

1. Open **Core settings** under **Auto approval**. The reviewer makes a separate call to the current execution model by default. You can choose a different **Default review model**. Reviews can incur additional charges. The provider receives commands, working directories and relevant instructions. It may also receive file excerpts and conversation history, including subagent progress reports, if the reviewer requests them. Check [what the reviewer receives](<docs/user-reference.en.md#privacy>) before choosing a provider.
2. Start a conversation, click the current access mode in the chat bar, and select **自动审批** (Auto approval). Use the ✦ button beside it to choose a review model and reasoning effort for just this session.
3. Prepare an empty test folder outside your workspace. Replace the bracketed text with its absolute path and send the assistant this request.

> Create hello.txt in [absolute path to the test folder] and write one line containing hello. I authorize only the creation of this file. Stop if it already exists. If you need extra access, request a one-time escalation.

4. When the assistant requests extra access, a status bar appears above the input. The collapsed card shows the reason for the request when available. Choose **View / Take over** to inspect the command and decide early. Open **Review history** at the top of the conversation to see the decision, reason and token usage. On a narrow screen, look under **…**. If the request was approved, check the file to confirm the write succeeded.

While a review is in progress, you can add instructions or withdraw authorization in the main conversation. The plugin restarts active reviews, including subagent reviews, with your new message. This cannot undo actions that have already run.

By default, requests the AI does not approve are denied. To decide these requests yourself in the main conversation, set **When AI doesn’t approve** to **Ask me** and save. A yellow card shows the reason. Check the action and choose **Allow once** or **Reject**. **Safety blocks, requests above your access limit and unapproved subagent requests are always denied.**

By default, you have 5 minutes to decide before the request is denied. The timer keeps running when you hover over or focus the card. Click **+3 min** to add time, or use **Pause** and **Resume**. In [Core settings](<docs/user-reference.en.md#configuration>), you can change the time limit and the time added per click, or remove the limit.

Review models can make mistakes. If you need the final say, switch back to Workspace Write before starting the task. By default, the plugin stores summaries locally, including commands, reasons and token usage. Remove secrets, private paths and conversation content before sharing records.

## Review computer actions

By default, you approve app access and system keyboard and mouse control in DSH’s built-in computer use tool (CUA). Before delegating these decisions, check that you can share the window contents with your model provider. **Text redaction does not mask sensitive information in screenshots.**

Open **Visual auto approval (CUA)** in the plugin settings. If your usual reviewer only accepts text, select **If reviewer can’t see images** and choose a visual review model that accepts images. Select **Batch** or **Per action** and save. In the chat bar, set **Access mode** to **自动审批** (Auto approval).

- **Batch** reviews the script and a window screenshot before the first click, keystroke or other change. A different window requires a separate review, even within the same script.
- **Per action** reviews each click, keystroke or other change separately. This usually takes longer and uses more tokens.

Both modes grant app and input access only for the current session. If a request comes to you, the yellow card shows the scope of approval and any attached screenshot. Turning off visual review leaves existing permissions in place. Start a new session to avoid reusing them. See [model selection and screenshot previews](<docs/user-reference.en.md#visual-approval>).

[Troubleshooting](<docs/user-reference.en.md#troubleshooting>) · [Disable and uninstall](<docs/user-reference.en.md#uninstall>) · [Report a problem](<https://github.com/MC5Spear/dsh-approve-for-me/issues>)

An independently maintained third-party plugin. [MIT license](<LICENSE>) · [Third-party notices](<NOTICE>) · [Apache-2.0 license](<LICENSES/Apache-2.0.txt>)
