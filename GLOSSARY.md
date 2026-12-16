# HomeMail Glossary

HomeMail is a self-hosted web mail client for a family that reads, organizes, and sends mail through one Stalwart mail server. The terms below are the canonical domain vocabulary for the repository; use them in issues, code, routes, and tests.

## Workspaces and navigation

**Mail client**:
The user-facing application for everyday work with mail.
_Avoid_: Website, mail site

**Mail workspace**:
The primary area where a family member navigates mailboxes, scans messages, and works with the selected message.
_Avoid_: Dashboard, control panel

**Settings workspace**:
The secondary area where a family member configures mail behavior, organization, interface, data, and security preferences available to that member.
_Avoid_: Settings tab, system area, mail workspace

**Contacts workspace**:
The dedicated area where a family member manages contacts and contact groups used when addressing mail.
_Avoid_: Contacts setting, address folder

**Personal address book**:
The private collection of contacts and contact groups owned by one family member and available when composing from any mailbox assigned to that member.
_Avoid_: Mailbox contacts, family address book, shared contacts

## People and identity

**Family member**:
A person who uses the HomeMail instance for everyday work with mailboxes assigned to that person. Every signed-in family member has equal standing inside HomeMail; there is no internal role distinction.
_Avoid_: Mailbox owner, administrator, operator

**Server operator**:
The person who holds Stalwart administrator credentials and manages the mail server directly through Stalwart Web Admin or Stalwart's own tooling. Server operation is outside the HomeMail product boundary; HomeMail neither provides nor brokers Stalwart administration.
_Avoid_: Admin user, app administrator

**HomeMail identity**:
The durable record of a family member inside HomeMail. It is linked to the verified Stalwart OIDC issuer and subject and is separate from every mailbox assigned to that member.
_Avoid_: Email identity, mailbox account, account ID

## Mailboxes and settings

**Mailbox**:
A server-backed email identity and message store that a server operator can make available to a family member.
_Avoid_: User, account, mail folder

**Private mailbox**:
A mailbox assigned to exactly one family member. A family member may have more than one private mailbox.
_Avoid_: Shared mailbox, user account

**Mailbox assignment**:
The authorization relationship that allows a family member to use a mailbox through HomeMail.
_Avoid_: Account switch, mailbox ownership, login

**Member preference**:
A personal HomeMail setting that follows a family member across every assigned mailbox, such as theme, language, density, accessibility, keyboard, and general notification preferences.
_Avoid_: Mailbox setting, system setting, browser setting

**Mailbox setting**:
A setting whose behavior or data belongs to one mailbox or sender identity, such as signatures, aliases, forwarding, auto-reply, auto-sort rules, Sieve scripts, folders, labels, and subscriptions.
_Avoid_: Member preference, system setting

**Sender identity**:
An address and display name that a family member may choose as the sender when composing from a mailbox, as reported by the mail server.
_Avoid_: Account, mailbox, alias-only sender

**Mail folder**:
A server-backed container that determines where a message is stored.
_Avoid_: Quick view, filter

**Label**:
A mailbox-scoped marker on a message. HomeMail stores the label assignment as a native JMAP keyword with the `$label_*` prefix and keeps the label's name, color, and ordering as local metadata.
_Avoid_: Tag, category, local-only label

**Quick view**:
A reusable selection of messages that match a common condition without changing where those messages are stored.
_Avoid_: Folder, smart folder

**Mail search**:
A search across all available mail whose scope can be explicitly narrowed to a mail folder or another condition.
_Avoid_: Folder search, quick view

## Mail presentation and reading

**Flat message list**:
An optional presentation where every message appears as its own item, including messages that belong to the same exchange.
_Avoid_: Default message list, conversation view

**Conversation view**:
The default presentation that groups related messages into a single exchange while preserving each message inside it.
_Avoid_: Folder, thread folder, flat message list

**Conversation action**:
An operation applied to the messages in a selected conversation that belong to the current mail folder.
_Avoid_: Whole-thread action, message action

**Message reader**:
The dedicated view where a family member reads and acts on a selected conversation, or on one message when using the flat message list.
_Avoid_: Message preview, reading pane

**Message source**:
The exact server-provided RFC 822/MIME source of one specific message, including its original headers, encodings, MIME boundaries, and body parts.
_Avoid_: Conversation source, reconstructed message, page source

**Message draft**:
An unsent message being prepared by a family member, whether it is new, a reply, or a forward.
_Avoid_: Compose window, reply editor

## Mail automation and sending

**Auto-sort rule**:
A mailbox setting that evaluates a saved condition against messages — both newly arriving mail and, optionally, mail already sitting in a folder — and applies one or more actions such as moving the message to a mail folder, marking it read, or marking it important.
_Avoid_: Filter, quick view, mail rule

**Auto-sort engine**:
The single JavaScript matching and action engine that evaluates auto-sort rules for both new and existing mail. It is the only execution path for auto-sort rules; rules are never translated into or synced to Sieve.
_Avoid_: Sieve auto-sort, server-side auto-sort rules, matching engine per path

**Forwarding**:
A mailbox setting that redirects incoming messages to another address. HomeMail implements forwarding through the managed Sieve script `homemail-forwarding` and never modifies or overwrites a third-party active Sieve script.
_Avoid_: Auto-sort Sieve script, mailclient-auto-sort

**Auto-reply**:
A mailbox setting that sends automatic replies while enabled or within a schedule. HomeMail implements auto-reply through the native JMAP `VacationResponse` capability.
_Avoid_: Sieve vacation script, local auto-responder

**Sieve script**:
A server-side mail filtering script managed directly by a family member through the Sieve editor. HomeMail does not generate or activate auto-sort Sieve scripts; only the managed `homemail-forwarding` script is owned by HomeMail.
_Avoid_: Auto-sort script, mailclient-auto-sort

**Scheduled send**:
A message that a family member sends at a future time. HomeMail uses the native JMAP `EmailSubmission` `FUTURERELEASE` capability with `HOLDUNTIL` or `HOLDFOR` instead of a local scheduled-send queue.
_Avoid_: Local scheduled message, delayed-send runner

**Undo send**:
The short cancellation window after sending a message. HomeMail cancels the pending native JMAP `EmailSubmission` during that window.
_Avoid_: Local undo queue, client-side holding

**Realtime subscription**:
The single server-side subscription per mailbox account that listens to the JMAP `eventSourceUrl` SSE stream and fans events out to browser clients and the auto-sort engine, with one shared fallback poller when the server does not provide `eventSourceUrl`.
_Avoid_: Per-tab polling, per-client JMAP subscription, 15-second tab poll

## Local state and operations

**HomeMail database**:
The embedded SQLite database at `data/homemail.db`, running in WAL mode, that stores HomeMail's structured local state. It is the single store for sessions, settings, encrypted OAuth material, contacts, auto-sort rules and jobs, subscriptions, hotkeys, and label metadata.
_Avoid_: JSON storage, lock-file store, external database server

**Legacy JSON backup**:
The directory `data/legacy-json-backup/` where the one-time automatic migration moves the original JSON state files after successfully importing them into the HomeMail database. The files are kept as a rollback copy, never deleted by the migration.
_Avoid_: Deleted JSON files, migration archive

**Security log**:
An append-only JSON Lines file under `data/security-logs/` with daily rotation, kept outside the HomeMail database for security audit events.
_Avoid_: Database audit table, combined application log
