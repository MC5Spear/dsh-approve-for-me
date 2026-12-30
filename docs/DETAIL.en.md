# Auto approval

The first stable release, `1.0.0+dsh.0.4.0`, supports DSH `0.4.0-rc.1` and `0.4.0-rc.2` within the range `>=0.4.0-rc.1 <0.5.0`.

Choose **自动审批** (Auto approval) from **Access mode** in the chat bar. The workspace sandbox stays in place. A separate model call reviews requests for extra access. You can use the conversation’s model or choose a different reviewer.

## Can it review computer actions?

By default, you approve app access and system keyboard and mouse control in DSH. If your reviewer accepts images, choose one of the following modes in **Visual auto approval (CUA)** to have it review permissions and actions. App and input permissions apply only to the current session.

- **Batch** checks the script against a window screenshot. Actions in the same window get one review per script. A different window requires a new review.
- **Per action** checks each click, keystroke or other change separately. It usually takes longer and uses more tokens.

Your model provider receives screenshots. Text redaction does not mask images. Turning off visual review leaves existing permissions in place. Start a new session to avoid reusing them.

## How do I check a request or take over?

The reviewer checks the action, justification, working directory, your instructions and project guidance. It can read relevant files and conversation excerpts as needed. New instructions in the main conversation restart pending reviews, including those for subagents.

By default, requests are denied if the reviewer declines or times out. Choose **Ask me** in **Core settings** to decide yourself. The yellow card shows the reason, the scope of approval and any available screenshot. You have 5 minutes by default before the request is denied. Use **+3 min** as often as needed, or pause and resume the timer.

Subagent requests never wait for a human decision. The plugin immediately denies sandbox escalations that exceed your access limit or trigger a built-in safety rule.

## What gets saved?

By default, the plugin saves a local summary with the command, reason and token usage. Open **Technical and audit IDs** to inspect a review error or check whether Visual Weave tools were offered and used. **Full details** also saves the model input, response and previews of any screenshots used in the review.
