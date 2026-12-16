# Auto-Sort Rules Guide

## Overview

Auto-sort rules evaluate saved conditions against messages and apply actions such
as moving a message to a folder, marking it read, marking it important, or
labelling it. All rule matching goes through a single engine
(`lib/apply-auto-sort-rules.ts`), and rules are also converted into a managed
Sieve script where Sieve can express the condition and action.

Background processing is built into the HomeMail server process:

- `instrumentation.ts` starts the in-process daemon (`lib/auto-sort-daemon.ts`)
  on every Node.js server boot; the `/api/health` handler also calls
  `startAutoSortDaemon()` as a fallback.
- The daemon watches every account with an OAuth token, reacts to new-message
  events from the mail provider, and polls the background job queue every
  10 seconds.
- A periodic full scan runs `scripts/process-auto-sort-rules.ts` over all
  authorised accounts: first about two minutes after startup, then every
  10 minutes.
- The list of watched accounts is refreshed every 60 seconds from the OAuth
  token store.

No cron job, sidecar container, or `npm run auto-sort && npm start` command is
required. The standalone script is only a manual one-shot sweep for debugging.

## How Matching Works

`lib/apply-auto-sort-rules.ts` implements the shared matcher used by both live
processing and the background apply/preview jobs.

Supported condition fields include `from`, `to`, `cc`, `bcc`, `subject`, `body`,
`date`, `size`, `status`, `folder`, `tags`, `messageId`, `attachment`, and
`filename`; groups combine conditions with `AND` or `OR` and may be nested.
String comparisons are case-insensitive; `matches` supports `*` and `?`
wildcards.

`body`, `cc`, and `bcc` conditions need the full message, so the matcher fetches
message detail when the list item does not contain those fields:

- up to 3 attempts with exponential backoff (200 ms, 400 ms, 800 ms);
- an extra 2-second delay after a `Too Many Requests` response;
- HTML-only bodies are stripped of `<style>`, `<script>`, and tags to produce
  plain text;
- if no body text is available, the message snippet is used as a fallback.

The daemon and periodic scan process all non-system folders, skipping `sent`,
`trash`, `drafts`, and folders whose name looks like a deleted-items folder.

### Sieve synchronisation

Saving rules triggers a best-effort sync to a managed Sieve script on the mail
server. Sieve conversion supports:

- fields: `from`, `to`, `cc`, `bcc`, `subject`, and `size`;
- actions: move/fileinto, mark read, mark important, delete (when the trash
  folder is known), and forward.

Rules or actions that Sieve cannot express (`body`, `date`, `tags`, `folder`,
`status`, `messageId`, `attachment`, `filename`, `label`, `autoArchive`,
`autoDelete`, `autoReply`) are left to the JavaScript daemon, which still sees
them. Manual sync is available through `POST /api/mail/filters/rules/sync-sieve`.

## Triggering and Managing Runs

All endpoints require a signed-in session. Mutating requests must include the
CSRF header `X-CSRF-Token` (see [API.md](./API.md#csrf-protection)).

- **Apply to existing messages:**
  `POST /api/mail/filters/rules/apply` with `{ "ruleId": "..." }` queues a
  background job and returns `{ "queued": true, "jobId": "..." }`.
- **Preview matches (read-only):**
  `POST /api/mail/filters/rules/preview` with `{ "conditions": { ... } }` queues
  a preview job and returns `{ "jobId": "..." }`.
- **Job status:**
  `GET /api/mail/filters/rules/jobs?jobId=...` or
  `GET /api/mail/filters/rules/jobs?ruleId=...`.
- **Manual full sweep for the signed-in account:**
  `POST /api/mail/filters/rules/auto-sort/run` starts a background sweep and
  returns immediately. It is rate-limited to 5 requests per minute by default.
- **Reset processed-message history:**
  `POST /api/mail/filters/rules/reset-processed` clears the account's cache so
  messages can be evaluated again.

### CLI one-shot sweep

```bash
npm run auto-sort
```

This runs one sweep over all accounts that currently have an OAuth token. Use it
for debugging or backfilling; it is not required for normal production operation.

## Processed Message Cache

The periodic scan keeps a per-account cache of messages it has already sorted in
`DATA_DIR`. Entries expire after 30 days and the cache is capped at 10,000 most
recent messages per account. A message whose rule action was deferred (for
example, an age-based action that is not due yet) is not cached, so a later
sweep evaluates it again. Reset the cache from the UI or with the reset endpoint
when a message should be re-evaluated.

## Storage and Logs

Rules are stored in `DATA_DIR/filter-rules.json` (with a one-time migration of
legacy rules from `./data/filter-rules.json` when `DATA_DIR` differs). Writes
are serialised with `<name>.json.lock` files, so HomeMail runs as a single
instance with one shared `DATA_DIR` (see
[DEPLOYMENT.md](../DEPLOYMENT.md#ограничения-хранения)).

Useful log prefixes:

- `[auto-sort]` — periodic/manual full sweeps;
- `[auto-sort-daemon]` — watchers, event queues, and background jobs;
- `[apply-auto-sort-rules]` — matching and body checks;
- `[sync-sieve]` — Sieve script synchronisation.

In Docker: `docker compose -f docker-compose.production.yml logs -f webmail`.

## Troubleshooting

### A rule does not match

1. Confirm the rule is enabled and the conditions are valid.
2. For `body` rules, check that the message detail can be fetched; the guide logs
   retry attempts and body-check results.
3. Remember that matching is case-insensitive and folder scans skip `sent`,
   `trash`, `drafts`, and deleted-items folders.
4. If the message was already sorted earlier, reset the processed cache and run
   the rule again.
5. Check `[apply-auto-sort-rules]` and `[auto-sort-daemon]` logs for OAuth
   reauthorization pauses or provider errors.

### Too many requests

The daemon and matcher back off on rate-limit responses: matching waits two
seconds after `Too Many Requests`, and bulk moves fall back to individual
requests with delays. Large mailboxes and many enabled rules take longer; narrow
conditions or run the sweep less often.

### Messages are processed twice

The periodic scan skips ids in the per-account processed cache. If a rule was
changed and should apply again, reset the cache first; messages that were
deferred are intentionally not cached.

### Auto-sort does not run at all

Check webmail logs for `[auto-sort-daemon] Starting auto-sort daemon`. The
daemon needs a Node.js runtime, at least one authorised OAuth account, and a
writable `DATA_DIR`. If an account's OAuth grant was revoked, the daemon pauses
that account until the member signs in again through OAuth.

## Best Practices

- Test a new rule with the preview or a manual run before enabling it.
- Use specific conditions and keep the number of enabled rules small.
- Keep the processed cache intact unless you intentionally want a re-scan.
- Back up `DATA_DIR` with `npm run backup` (requires `BACKUP_ENCRYPTION_KEY` or
  `SESSION_SECRET`); rules are included in the local backup.
