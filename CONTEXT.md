# HomeMail

HomeMail is a self-hosted web mail client for a family that reads, organizes, and sends mail through one Stalwart mail server.

Canonical domain vocabulary lives in [GLOSSARY.md](./GLOSSARY.md). Architecture decisions are recorded in [docs/adr/](./docs/adr/).

HomeMail has no internal role distinction and no instance-administration surface inside the application (ADR 0008, ADR 0009). Every signed-in family member has equal standing. Stalwart administration, mailbox lifecycle, domains, credentials, and credential recovery remain with the server operator through Stalwart Web Admin and Stalwart's own tooling.
