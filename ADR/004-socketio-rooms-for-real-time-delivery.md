# ADR-004: Socket.IO rooms for room and per-user delivery

Status: accepted
Date: 2026-08-15

## Context

The gateway must deliver three kinds of messages:

1. **Room events** — `message:new`, `users:update`, `system`, `typing` — to everyone currently in a room (and, for room messages, the sender too).
2. **Global presence** — `users:online`, `room:new` — to every connected client.
3. **DMs** — `dm:new`, `dm:typing`, `dm:history` — to the two participants only, delivered even to a peer who has not opened the conversation.

Naive approaches fail: emitting everything to every socket forces clients to filter and leaks DMs; maintaining per-room socket sets by hand duplicates what Socket.IO already does.

## Decision

Use Socket.IO's built-in room mechanism as the addressing bus:

- **`room:<roomId>`** — every client that joins a room also `socket.join`s it. Room broadcasts go to `server.to(roomName).emit(...)`; room messages are scoped here (an earlier version emitted `message:new` globally — a correctness bug fixed to scope it to the room).
- **`user:<email>`** — every authenticated socket joins this room on connect. DMs are emitted to `server.to('user:' + email).emit(...)` for each participant, so a peer receives `dm:new` regardless of which room they are in or whether they have the conversation open.
- **Global events** — `users:online` and `room:new` genuinely need all clients, so they use `server.emit(...)`.
- **Origin server** — when a client creates a room, `RoomsService` calls back into the gateway (`emitRoomCreated`) so REST-driven changes propagate to sockets; the gateway stays transport-agnostic for everything else.

`ChatService` still keeps the *observable* membership in Redis (ADR-002) for presence/history reads; Socket.IO rooms handle *delivery* only.

## Alternatives

- **Client-side filtering (emit everything to everyone).** Rejected: O(n) fan-out per message, DMs leak to non-participants in payload, and clients must implement filtering — this is exactly what the room bus exists to avoid.
- **Manual socket registries (Map of socketId → room).** Rejected: duplicates Socket.IO's room implementation and loses its atomic join/leave semantics and disconnect cleanup.
- **Socket.IO Redis adapter for multi-instance fan-out.** Deferred: required only when running multiple gateway processes (see README Future Improvements); the codebase's `server.to(...)` calls are already adapter-ready.

## Consequences

Positive:
- O(participants) delivery for room events, O(1)-ish for DMs via rooms.
- DMs reach the peer without an open conversation, and third parties never receive the payload.
- Disconnect handling is trivial: Socket.IO auto-removes sockets from rooms; the gateway only broadcasts the `users:update`/`users:online` deltas.
- The message broadcast is scoped correctly (sender's room), preventing cross-room leaks.

Negative:
- Delivery is in-process; horizontal scaling requires the Redis adapter (documented seam, not implemented).
- Presence (Redis) and delivery (Socket.IO rooms) are two mechanisms that must be kept consistent by the gateway — the gateway is the only writer of both, which keeps that invariant local to one class.
