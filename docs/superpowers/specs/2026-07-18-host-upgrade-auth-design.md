# Host upgrade-time auth

## Problem

The server accepts the `/host` WebSocket first and verifies the handshake
proof afterward (async). Frames the host sends immediately on open
(`connection_ping`, `host_pubkey`) can arrive during that await, when no
message listener is attached, and are silently dropped. A dropped
`host_pubkey` leaves the server unable to verify client chat JWTs until the
host reconnects.

## Design

Authenticate before accepting the socket; make everything after acceptance
synchronous.

- `WebSocketServer({ noServer: true })`; add `server.on('upgrade', ...)`.
- `/host`: run `verifyHandshakeProof` + `clientUsername` checks in the
  upgrade handler. Failure → raw `HTTP/1.1 401 Unauthorized`, destroy
  socket. Success → `wss.handleUpgrade(...)`, emitting `connection` with
  the validated identity as third argument.
- `/ws`: `handleUpgrade` pass-through; connection-handler logic unchanged
  (browsers cannot read upgrade HTTP status, and clients rely on close
  1008 vs 4503 to distinguish auth rejection from host unavailability).
- Unknown path: HTTP 404, destroy.
- Host connection branch drops its awaits: takeover eviction, context
  creation, and listener attach run synchronously after accept. The 101
  is sent only after auth, so the host's `open` — and its first frames —
  cannot precede the listener.
- Guard the raw socket against error/close during the verification await.

## Behavior changes

- Host auth rejection: HTTP 401 instead of post-accept close 1008. The
  host transport treats both as a failed attempt (backoff reconnect); no
  host change.
- Unchanged: takeover close 4001, post-accept jkt-mismatch close 1008.
- `doc/protocol.spec.md` close-code section updated.

## Out of scope

- `/ws` client auth flow.
- Moving `host_pubkey`/`min_iat` into the proof claims (removes the
  ordering dependency by design; possible follow-up).

## Tests

- Heartbeat test: ping sent immediately on open gets its pong on first
  send (remove the retry workaround) — regression test for the race.
- Invalid proof → upgrade rejected 401, no `connection` event.
- Update any test expecting close 1008 for pre-accept auth failure.
