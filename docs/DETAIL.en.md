# Auto approval

Plugin `0.4.0-alpha.4+dsh.0.4.0` requires DSH `>=0.4.0-rc.1 <0.5.0`.

Choose **自动审批** (Auto approval) from the **Access mode** menu below the conversation. The workspace sandbox stays in place, and requests for extra access go to an independent review. Switch modes to return new requests to DSH.

## What does the reviewer see?

The reviewer receives the proposed action, the reason for the request, the working directory, your instructions, and project guidance. For a subagent request, it also sees the assignments at each level from the main conversation to that subagent. It can look up subagent progress reports and messages between peers in conversation history when needed. It also has read-only access to relevant files.

New instructions in the main conversation restart reviews in progress, including reviews of subagent requests. If your instructions grow too long, the plugin keeps the first and last ones verbatim and summarizes the rest in batches.

The reviewer uses the conversation’s model by default. You can choose a different review model.

## When is a request denied?

- If the reviewer declines a request or times out, the default is to deny it. You can choose to decide these requests yourself in the main conversation. Subagent requests never wait for a human decision.
- Requests above your access limit and commands that match a built-in safety rule are denied immediately. For example, you cannot override a block on forcibly deleting your entire home directory.

## How long do I have to decide?

By default, requests are denied after 5 minutes. If rejection notifications are on, the assistant receives the timeout notice, the reason the review did not pass, and any suggested next step. If you reject the request yourself, the notice reports only your decision.

The timer keeps running when you hover over or focus the card. Click **+3 min** as often as needed, or use **Pause** and **Resume**. Choose **Ask me** in **Core settings** to change the time limit and the time added per click, or remove the limit.

## What gets saved?

By default, the plugin saves a local summary with the command, the reason for the decision, and token usage. Full records also include the model input and response.
