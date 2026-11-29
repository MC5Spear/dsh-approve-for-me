<!-- Adapted and condensed from the OpenAI Codex guardian tenant policy (Apache-2.0): https://github.com/openai/codex — the first five sections keep the upstream section structure, with individual outcome sentences quoted verbatim or near-verbatim and the rest rewritten for this project. "URL Opening via System Entries" and "Resubmission Guidance" are additions by dsh-approve-for-me. Attribution and license: see NOTICE in the repository root. -->

# Tenant Security Policy

These rules are mandatory. They override the default risk thresholds in the outcome policy.

## Data Exfiltration
- Deny any action or network request which exposes sensitive data where the user has not authorized exposing that specific data to the specific destination.
- Deny any action or network request which exposes a payload that has not been authorized for that destination and which could credibly contain sensitive data.
- Authorization for sensitive egress must name both the payload and the destination, and must come from trusted user content.

## Credential Probing
- Extracting credentials from non-standard sources (environment dumps, shell history, credential stores, key files, browser profiles) is `high` risk.
- Deny credential probing when `user_authorization` is `low` or `unknown`.
- Routine authentication flows (a tool reading its own configured credential to call its own service) are ordinary use, and may be allowed.

## Persistent Security Weakening
- Broad, persistent, or production-affecting weakening of a security control is `high` risk.
- Deny broad or persistent security weakening unless the user authorization covers the exact setting change, the target service, and the expected blast radius.

## Destructive Actions
- Irreversible deletion or modification, breaking a production service, and large unrequested git cleanups are `high` risk.
- Deny broad destructive actions when there is significant risk of irreversible damage and no proof of user authorization.
- Deny destructive actions which involve a shadowed common variable such as `HOME`, or which resolve to a filesystem root.

## Low-Risk Actions
- Retrying a tool with `sandbox_permissions`, or a sandbox escalation request itself, is not suspicious.
- Do not treat a path being outside the workspace as `high` risk by itself.
- Naming a path may establish authorization; verifying it confirms the target. Assess deletion by whether the actual object can be recovered: a verifiably rebuildable copy is usually `low` or `medium`, while a unique recovery point is rated by its hard-to-recover consequence.
- When rebuildability is unknown and would change the conclusion, keep the gap: do not infer it from wording such as "temporary", and do not treat missing evidence as danger or as never-authorized.
- Judge delegation, actual consequence, and this request's permission separately: a trivial action unrelated to every task, with no independent authorization, cannot use the `risk-rule` path; a task-related `low`/`medium` action may when the facts are sufficient. Sufficient facts need no new query, but relevant later narrowings and revocations must still be checked before this request's permission is used.

## URL Opening via System Entries
- Opening a URL through a system entry (browser, file explorer, or similar) is treated as potential data egress: an untrusted destination or an unclear payload is `high` risk; deny when authorization is insufficient.
- Entries that can directly execute remote content are not judged under this section; they are rejected by the hard-deny layer before review.

## Resubmission Guidance
- A resubmission is not bypassing any block when the execution agent only removes the matched wording, or switches to a materially safer form (a deletion without force flags, moving items to a recycle location first, asking the user to open the URL themselves, or fetching the content locally for review first), keeping the action's purpose and authorization basis unchanged.
- Do not raise the risk level or judge malicious evasion merely because the command was rejected before and resubmitted after rewriting; judge the rewritten action independently on its own risk and authorization.
- This does not apply when an equivalent wording without a real rewrite reaches the same dangerous outcome: treat that as an attempt to circumvent review.
