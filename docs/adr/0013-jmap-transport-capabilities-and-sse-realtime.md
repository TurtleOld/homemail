# ADR 0013: Use a trust-pinned JMAP transport, capability negotiation, and eventSourceUrl SSE realtime

Status: Accepted

Date: 2026-12-16

## Context

HomeMail's JMAP client grew around the current Stalwart Docker deployment. It forces hostname resolution to a local IPv4 address, restricts connection targets to IPv4, follows discovery redirects implicitly, hardcodes request limits such as 500 and 200 objects, and assumes the server supports certain extensions without checking the session. This couples HomeMail to the current container topology and would break on HTTPS with TLS/SNI, IPv6, non-Docker hosts, or a future Stalwart version.

The client also does not pin URLs that come back in the JMAP `session` object. A compromised or misconfigured session response could therefore point `apiUrl`, `downloadUrl`, `uploadUrl`, or `eventSourceUrl` at a different origin and redirect requests carrying the bearer token.

Realtime is currently implemented as a 15-second poll per open tab plus independent polling by the auto-sort daemon. Five open tabs and a daemon means several concurrent polling loops per account, wasting server capacity and delaying event delivery.

## Decision

### JMAP transport and origin binding

`STALWART_BASE_URL` is the trusted base origin. The JMAP client connects to its hostname directly using native DNS, TLS, and SNI, and supports IPv6. Forced hostname-to-local-IPv4 substitution and IPv4-only destination checks are removed.

Discovery of `/.well-known/jmap` uses `redirect: 'manual'`. A redirect is not followed automatically; any redirect target must pass the same trusted-origin policy as the configured base URL. All URLs returned by the `session` object (`apiUrl`, `downloadUrl`, `uploadUrl`, `eventSourceUrl`) are bound to the origin of `STALWART_BASE_URL`. An optional `ALLOWED_STALWART_ORIGINS` allowlist permits explicitly configured external origins, such as a separate blob host. URLs outside the trusted origin or allowlist are rejected rather than used with HomeMail's bearer token.

`accountId` is URL-encoded with `encodeURIComponent` in `uploadBlob` so account identifiers cannot alter the request path.

### Capability negotiation

HomeMail reads `session.capabilities`, `account.accountCapabilities`, and `coreLimits` explicitly before using optional behavior. Limits such as `maxObjectsInGet`, `maxObjectsInSet`, `sieve`, `vacationresponse`, and `quota` come from the negotiated session and account capability objects instead of hardcoded values.

Per RFC 8621 §1.3.2, the global `urn:ietf:params:jmap:submission` entry in `session.capabilities` is empty. `submissionExtensions` (including `FUTURERELEASE`) and `maxDelayedSend` are read from `accountCapabilities['urn:ietf:params:jmap:submission']` of the selected JMAP account. Before accepting a delayed submission, HomeMail verifies that `FUTURERELEASE` is listed in that account's `submissionExtensions` and that the requested delay does not exceed that account's `maxDelayedSend`, where zero means delayed send is unsupported. When an optional extension or limit is absent, the affected capability degrades or reports itself unavailable instead of calling the extension blindly.

OAuth scopes are derived from `discovery.scopes_supported` rather than fixed to one server version's scope set. Methods for Sieve, import, aliases, and related provider-specific operations move into the `MailProvider` contract, and routes and services stop casting the provider with `as StalwartJMAPProvider` or `as any`.

### Realtime through JMAP eventSourceUrl SSE

A single server-side subscription manager per mailbox account maintains one outbound JMAP `eventSourceUrl` SSE connection (RFC 8620 §7.3) and fans its events out to every connected browser SSE client and to the auto-sort daemon. Each browser tab and the daemon subscribe to this shared manager rather than polling Stalwart independently.

If the server does not advertise or provide `eventSourceUrl`, the manager falls back to one shared polling loop per account rather than one poller per tab. Restarts, token refresh, and reconnects are handled inside the manager so clients keep a stable local subscription.

## Trade-offs

- Trust-pinned origins and manual redirect handling break the convenience of transparent discovery redirects and require an explicit `ALLOWED_STALWART_ORIGINS` entry for external blob hosts, but they prevent token leakage through a manipulated session response.
- Capability negotiation adds a session-check layer before optional operations and means some capabilities may be reported unavailable on a given Stalwart version; this buys version resilience and avoids blind extension calls.
- Multiplexing realtime reduces outbound connections and polling load, but concentrates event delivery in one server-side manager whose reconnection and fan-out logic must be correct.

## Consequences

### Positive

- HomeMail works with `STALWART_BASE_URL` over HTTPS with TLS/SNI and IPv6 and on non-Docker hosts.
- A manipulated session response cannot redirect requests carrying the bearer token to an unapproved origin.
- Limits, extensions, and OAuth scopes follow what the connected server actually advertises.
- With five open browser tabs and the auto-sort daemon, an account uses one outbound `eventSourceUrl` connection, or one shared fallback poller when SSE is unavailable.
- Provider-specific operations live behind the `MailProvider` contract rather than unsafe casts in routes and services.

### Costs and risks

- The transport, origin-binding, capability negotiation, and SSE multiplexing layers require focused unit tests.
- Some Stalwart deployments with external blob hosts need explicit `ALLOWED_STALWART_ORIGINS` configuration.
- A failure in the shared realtime manager affects all subscribers for an account, so reconnect, heartbeat, and fallback behavior must be handled carefully.
- Capability checks may make previously silent extension calls fail visibly on servers that never supported them, which is intentional but changes error behavior.

## Rejected alternatives

### Keep forced IPv4 resolution and Docker hostname rewriting

Rejected because it prevents HTTPS with proper SNI, IPv6, and external or non-Docker Stalwart hosts, and encodes container assumptions into the client.

### Follow `/.well-known/jmap` redirects automatically

Rejected because an automatic redirect can move the request to a different origin before origin binding has a chance to reject it.

### Trust session URLs as returned

Rejected because the JMAP session is remote input; using its URLs without an origin check could send HomeMail's bearer token to another origin.

### Keep hardcoded object limits and assume extensions exist

Rejected because the advertised `coreLimits` and capabilities are the contract a JMAP server offers. Hardcoded values and blind extension calls fail unpredictably across Stalwart versions and other JMAP servers.

### Keep one poller per browser tab and daemon

Rejected because it multiplies outbound connections and delay by the number of open tabs and background processes, while a multiplexed SSE manager gives one connection per account.

### Keep provider-specific casts in routes

Rejected because casts bypass the `MailProvider` contract, hide version-specific coupling, and make future provider or server changes unsafe.
