# ADR 0012: Store local state in an embedded SQLite database in WAL mode

Status: Accepted

Date: 2026-12-16

## Context

HomeMail currently stores its structured local state as a collection of JSON files in `DATA_DIR` (`.settings.json`, `sessions.json`, per-account contacts, labels, templates, filters, jobs, and similar slots). Writers guard read-modify-write cycles with file-based `.lock` files and rewrite whole files atomically.

This file-based store has several failure modes for a long-running self-hosted deployment:

- A process killed by `SIGKILL`, OOM, or a crash during a write can leave a `.lock` file behind. There is no safe recovery path, so later writes hang or require manual deletion.
- Multiple Next.js workers, route handlers, and background daemons contend for the same JSON files through path-level locks and whole-file rewrites, which invites lost updates and race conditions.
- Every contact search reads and parses the full contacts JSON on each keystroke, so search cost grows with the address book and repeated lookups do unnecessary I/O.
- Whole-file backups are not a consistent snapshot of a live instance, and the CLI backup path used a static encryption salt, which weakens archive protection.
- Reading and rewriting large JSON documents is slow compared with transactional row updates and ordinary indexes.

HomeMail is a single-instance, self-hosted application: one family runs one deployment on one host. It does not need a distributed database or a network database server.

## Decision

HomeMail stores all structured local state in an embedded SQLite database at `data/homemail.db` (under `DATA_DIR`) using `better-sqlite3`.

The database runs in WAL mode with enabled foreign keys, a configured `busy_timeout`, and transactions around read-modify-write operations. All structured entities move into this store: sessions, settings, encrypted OAuth tokens and OAuth state, contacts and contact groups, auto-sort rules, filters, and jobs, subscriptions, hotkeys, push-subscription cache, and label metadata. Sensitive fields keep AES-256-GCM encryption with HKDF-separated keys. The file-based `.lock` mechanism is removed entirely.

HomeMail commits to a single-instance self-hosted model. The database lives on one host's local filesystem; shared network filesystems and multi-host writers are out of scope because SQLite WAL assumes coherent local locking.

The first startup on an installation with existing JSON files runs an idempotent one-time automatic migration. The migration imports each recognizable JSON slot into the database inside a transaction, verifies the imported data, and only then moves the original files into `data/legacy-json-backup/`. The originals are preserved as a rollback copy, not deleted. If the migration has already run or there are no legacy files, it is a no-op.

Backups use a consistent SQLite snapshot (`VACUUM INTO` or `.backup`) instead of copying files. CLI backup and restore (`scripts/backup.ts`, `scripts/restore.ts`) use an atomic snapshot, a unique salt per archive instead of a static salt, and a restore procedure that is safe while the application is running or being restarted. User-facing export and import (`/api/backup`) cover all user settings and auto-sort rules, not only a subset of files.

Contact search uses an indexed SQL query in the HomeMail database instead of reading and parsing the complete JSON document.

Security logs remain separate append-only files under `data/security-logs/*.jsonl` with daily rotation. They are not moved into SQLite, so the security audit trail stays independently readable and append-only.

## Trade-offs

- Embedded SQLite removes the dependency on a database server and gives transactional consistency, indexed queries, and no stale lock files, at the cost of adding a native module to the runtime image.
- SQLite limits HomeMail to one host (or at most same-host processes). This matches the target family deployment but rules out scaling the data directory across hosts.
- Keeping the migration automatic and one-time makes upgrades transparent, but the migration path, backup, and restore code must be tested carefully because they touch all existing local data.
- Keeping security logs as files means they cannot be queried transactionally with the database, but that preserves append-only behavior and lets operators inspect or ship them with existing log tooling.

## Consequences

### Positive

- WAL mode, transactions, and `busy_timeout` eliminate the stale `.lock` failure mode and reduce cross-process write races.
- Contact search uses an index instead of parsing the whole address book on every request.
- Backups are consistent snapshots of a live database, and each archive carries its own encryption salt.
- Existing installations preserve their data: migration is idempotent and the original JSON files remain available in `data/legacy-json-backup/`.
- Security logs retain their append-only, rotated JSONL format.

### Costs and risks

- `better-sqlite3` is a native dependency. Build tooling must be present in the Docker `builder` stage, while the clean `runner` stage must receive a compatible built module.
- The database file, WAL sidecar files, and migration backups become operational artifacts that deployment and restore tooling must handle correctly.
- The single-instance constraint is now explicit: shared network storage across hosts is unsupported.
- A failed or partial migration must never lose user data, so the import transaction, verification step, and legacy backup move require dedicated tests.
- Restoring a backup while HomeMail is running requires coordination with active writers so SQLite does not end up with mixed database generations.

## Rejected alternatives

### Keep JSON files and improve lock handling

Rejected because stale locks after abrupt process death, whole-file rewrites, and non-indexed contact search are structural problems of the file format, not a missing guard in one helper.

### Run a separate database server (PostgreSQL or similar)

Rejected because HomeMail's target deployment is a single self-hosted instance for a family. A separate database service adds operational surface without a scaling or consistency requirement that SQLite does not already meet.

### Store everything, including security logs, in SQLite

Rejected because security logs are append-only and benefit from remaining externally readable, rotatable files; mixing them into the transactional state store would give no benefit and complicate log shipping.

### Delete legacy JSON files after migration

Rejected because retaining the originals under `data/legacy-json-backup/` keeps a simple rollback path and avoids making a migration failure destructive.
