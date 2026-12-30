# Auto approval

Keep the workspace sandbox in place while an independent review model checks requests for extra access against your instructions—so you don’t have to babysit every prompt or grant full access to the whole session.

Select **Auto approval** in the chat bar’s **Access mode** menu to turn it on (independent from DSH’s built-in **Auto review** mode, which runs approved calls with full access). Configure your default reviewer and policies under **Settings**, or click the `✦` button in the chat bar to pick a reviewer for a single session.

## Visual auto approval (optional)

By default, you confirm app access and system keyboard/mouse permissions yourself in DSH’s Computer Use (CUA). With an image-capable reviewer, you can opt in under **Settings → Visual auto approval (CUA)** (granted permissions apply only to the current session):

- **Batch (recommended):** Reviews the full script alongside a window screenshot before the first action; follow-up steps in the same window continue without extra prompts, while switching windows triggers a new review.
- **Per action:** Reviews every click, keystroke, or similar step separately—more granular, with higher latency and token usage.

When enabled, screenshots of the target window are sent to your chosen model provider, so use it only on windows whose contents you can safely share.

## Review, take over, and history

During review, the model checks your instructions, working directory, and any needed read-only inspection. Sending a follow-up message in the main conversation automatically restarts pending reviews—including subagent requests—with your updated instructions.

Unapproved or timed-out requests are denied by default. Switching **When AI doesn’t approve** to **Ask me** displays a yellow decision card in the main session with a 5-minute countdown, **+3 min** extensions, and pause/resume controls. Safety-rule blocks, requests above your access limit, and unapproved subagent requests are always denied immediately.

Summaries are saved locally by default and can be inspected anytime under **Review history** at the top of the conversation. Switch to **Full details** in settings when you also want prompts, reasoning, and visual screenshot previews saved.

---

Supports DSH `0.4.0-rc.1` and `0.4.0-rc.2` (`>=0.4.0-rc.1 <0.5.0`). See the bundled user reference for full details and troubleshooting.
