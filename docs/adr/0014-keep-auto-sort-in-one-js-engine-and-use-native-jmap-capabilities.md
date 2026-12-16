# ADR 0014: Keep auto-sort in one JavaScript engine and use native JMAP capabilities

Status: Accepted

Date: 2026-12-16

Amends ADR 0011: removes the best-effort auto-sort rule sync into Sieve and keeps the single JavaScript matching engine as the only execution path for auto-sort rules.

## Context

ADR 0011 established `lib/apply-auto-sort-rules.ts` as the single source of truth for matching auto-sort rules, but kept `lib/auto-sort-to-sieve.ts` as a best-effort accelerator that translates a subset of rules into a Sieve script pushed to Stalwart. In practice that accelerator keeps two rule semantics alive, silently skips fields Sieve cannot express, and conflicts with the manual Sieve editor: saving a rule generates and activates the `mailclient-auto-sort` script, which can interfere with scripts a family member maintains directly.

Other mailbox behavior is still implemented through local state or generated Sieve even though the mail server provides native JMAP capabilities for it. Labels are stored only as local metadata instead of native JMAP keywords. Auto-reply and forwarding rely on generated Sieve. Delayed sending and Undo Send use a local scheduled-message queue and process runner, which duplicates server-side submission state and requires its own retry and crash-recovery logic. Some related tracking and push endpoints are dead code.

## Decision

HomeMail removes auto-sort rule synchronization to Sieve completely. The auto-sort engine (`lib/apply-auto-sort-rules.ts` with `lib/auto-sort-daemon.ts`) is the single and only execution path for auto-sort rules, for both newly arriving and existing mail. HomeMail no longer generates, updates, activates, or references the `mailclient-auto-sort` Sieve script, and removes `auto-sort-to-sieve`, `sync-rules-to-sieve`, and the `/api/mail/filters/rules/sync-sieve` route. The manual Sieve editor remains available for a family member's own scripts and no longer conflicts with auto-sort rules.

Installations that predate this decision may still have the previously generated `mailclient-auto-sort` script active in Stalwart. Removal therefore includes an idempotent one-time cleanup step that runs before forwarding or auto-sort scheduling resumes. HomeMail lists the account's Sieve scripts and inspects the active script; only if the active script is HomeMail's own `mailclient-auto-sort` script does it deactivate and delete that script. Any other active script is left untouched, and every user-authored Sieve script is preserved in full. The cleanup never modifies, deactivates, or deletes a script other than `mailclient-auto-sort`, and it never activates `mailclient-auto-sort` again. This prevents the legacy script from continuing to sort mail in parallel with the JavaScript engine or blocking `homemail-forwarding` activation.

HomeMail owns one managed Sieve script, `homemail-forwarding`, used only for forwarding. HomeMail creates and updates only that script and never modifies or deletes a family member's other Sieve scripts. Before activating `homemail-forwarding`, HomeMail checks the active script after the legacy `mailclient-auto-sort` cleanup and refuses to overwrite or replace an active third-party script, reporting the conflict instead.

Auto-reply uses the native JMAP `VacationResponse` capability instead of a generated Sieve script.

Labels use native JMAP keywords with the `$label_*` prefix for message-label assignment, while label metadata (name, color, ordering) stays local in the HomeMail database. A label is therefore visible as a keyword across JMAP clients without treating local metadata as the source of message membership.

Scheduled send and Undo Send move to native JMAP `EmailSubmission` with the `FUTURERELEASE` capability, using `HOLDUNTIL` or `HOLDFOR` according to the negotiated capabilities from ADR 0013. Per RFC 8621 §1.3.2, the global `urn:ietf:params:jmap:submission` capability in `session.capabilities` is empty; HomeMail reads `submissionExtensions` (including `FUTURERELEASE`) and `maxDelayedSend` from `accountCapabilities['urn:ietf:params:jmap:submission']` of the selected JMAP account. Before creating a delayed submission, HomeMail verifies that `FUTURERELEASE` is listed in that account's `submissionExtensions` and that the requested delay does not exceed that account's `maxDelayedSend` (zero means delayed send is unsupported). A scheduled message is held by the mail server as a delayed submission, and Undo Send cancels the pending submission during its window instead of running a local scheduled-message queue. When the selected account does not advertise the required capability, the feature reports itself unavailable rather than silently falling back to a divergent local mechanism.

Existing records in the local `allScheduledMessages` store are migrated before the old scheduled-send runner is disabled. The migration runs once, stops new claims by the old runner, and processes only records with a definite state. Pending records whose send time is already due are submitted immediately through native `EmailSubmission`; pending records with a future send time become delayed submissions using `HOLDUNTIL` at the saved time (or `HOLDFOR` for the remaining delay). Before submitting, HomeMail checks `FUTURERELEASE` and `maxDelayedSend` on the selected account; when the requested delay exceeds the account limit or `FUTURERELEASE` is unavailable, the record is retained locally and surfaced to the user for rescheduling rather than sent early or discarded. To avoid duplicate delivery — a local key alone does not guarantee deduplication of an `EmailSubmission/set` call — each migrated record carries a stable correlation key derived from its local ID, and the write-ahead protocol is explicit: before calling `EmailSubmission/set`, HomeMail atomically persists the local queue record in the `sending` state on disk. Only after the server response provides the created submission ID does HomeMail persist the mapping and remove the local record. If the response is lost or the process crashes before the submission ID is saved, the attempt has an unknown outcome and the record transitions to `needs_review` without an automatic retry. Records in `sending` or `needs_review` are never resubmitted automatically: they remain visible for reconciliation (check the Sent folder and server submission state) until resolved or discarded. Records marked `failed` (only when the server provably never accepted the message) may be offered for retry; `sent` records are finalized without sending again.

## Trade-offs

- Auto-sort rules now depend on the HomeMail auto-sort engine and daemon being available; Stalwart no longer enforces any part of an auto-sort rule on its own. This removes two divergent semantics and a source of "works here, not there" failures at the cost of relying on one process.
- Restricting HomeMail's Sieve ownership to `homemail-forwarding` protects a family member's own active script, but means forwarding cannot be enabled automatically when another script is active; the user must resolve the conflict explicitly.
- Native keywords make labels visible to other JMAP clients, but label colors and ordering remain HomeMail-local metadata and do not travel through JMAP.
- Native delayed submission moves queue ownership to Stalwart, eliminating local retry/crash-recovery state, but requires capability negotiation and a server that advertises `FUTURERELEASE`; unsupported servers cannot offer the feature.
- Migrating `allScheduledMessages` preserves pending deliveries and stores uncertain outcomes for manual reconciliation instead of risking duplicate sends, at the cost of requiring an explicit user decision for records the server already may have accepted.

## Consequences

### Positive

- One matching engine and one execution path mean an auto-sort rule behaves the same for new and existing mail.
- Saving, editing, or deleting an auto-sort rule never creates, activates, or modifies a Sieve script and never touches a family member's Sieve scripts.
- Forwarding is isolated in the managed `homemail-forwarding` script with an explicit guard against overwriting a third-party active script.
- Auto-reply, labels, scheduled send, and Undo Send use native JMAP capabilities instead of generated Sieve or a duplicate local queue.
- The manual Sieve editor and auto-sort rules no longer conflict.

### Costs and risks

- Auto-sort delivery depends on the in-process daemon working correctly; a stopped daemon means new mail is not auto-sorted until it runs again.
- The `homemail-forwarding` script guard needs clear error reporting and tests for active-script conflict cases.
- Moving labels to `$label_*` keywords requires a migration for existing local label assignments and coordination with the local metadata store.
- Delayed submission and cancellation rely on `FUTURERELEASE` semantics and capability checks; behavior differs on servers without that capability.
- The one-time legacy `mailclient-auto-sort` cleanup and the `allScheduledMessages` migration need careful idempotency and conflict tests, including accounts with active third-party Sieve scripts and records with uncertain send outcomes.
- Removal of outdated Sieve sync code and dead tracking/push code must update tests so no endpoint or script path remains reachable.

## Rejected alternatives

### Keep auto-sort rule sync to Sieve as an accelerator

Rejected because Sieve cannot express many rule fields, leaving two rule semantics and a partially enforced server-side subset that conflicts with the manual Sieve editor. ADR 0011's single-engine decision is now made complete.

### Translate every auto-sort rule into a generated Sieve script

Rejected because it cannot cover the supported fields and actions, would keep duplicating the matching engine, and would still conflict with user-authored Sieve scripts.

### Store labels only as local metadata

Rejected because message-label membership should live in the mail server's native JMAP keywords so it follows the message across clients; only display metadata stays local.

### Keep the local scheduled-message queue and runner

Rejected because native JMAP `EmailSubmission` `FUTURERELEASE` already holds delayed submissions and supports cancellation for Undo Send; duplicating that state locally adds crash-recovery, retry, and reconciliation logic for no benefit.

### Let HomeMail take over the active Sieve script for forwarding

Rejected because a family member may actively manage their own Sieve script; overwriting it would silently destroy their filters. A refusal with an explicit conflict is safer.

### Leave an already active `mailclient-auto-sort` script in Stalwart

Rejected because the legacy script would keep sorting mail in parallel with the JavaScript engine, preserve the duplicate semantics this ADR removes, and could occupy the active-script slot needed by `homemail-forwarding`. Removing only HomeMail's own script while preserving every user-authored script avoids both problems.

### Resubmit every legacy scheduled message automatically during migration

Rejected because records in `sending` or `needs_review` may already have been accepted by the server; automatic resubmission could deliver the same message twice. Uncertain records stay for manual reconciliation, while only provably pending or failed records are migrated or offered for retry.
