# Rattle Chat

Two stateless Rattle nodes serve HTTP/1.1 and WebSocket clients. Each room has one Redis stream shared by both nodes. You can post to one node, read the result from the other, and reconnect to either with a message ID. There is no browser UI.

**Use this locally with trusted clients.** Usernames are self-declared. Anyone who can reach a node can read or write any room. The example has no authentication, TLS, or origin restrictions. Compose publishes the API ports on loopback and keeps Redis off the host ports.

## Start

Use Docker Desktop or Docker Engine with Compose v2 and support for `linux/amd64` containers. The initial build needs internet access. On Apple silicon enable x86-64 emulation in Docker Desktop if needed.

```sh
docker compose up -d --build
curl -fsS http://127.0.0.1:8081/health
```

Run the commands from this directory. Set `PORT_A` and `PORT_B` to change the default ports 8081 and 8082. The service listens on port 8080 inside each container. The `REDIS_ADDR` environment variable points both nodes at `redis:6379`.

### Post on A and read on B

```sh
curl -fsS http://127.0.0.1:8081/rooms/lounge/messages \
  -H 'X-User: ada' -H 'Content-Type: text/plain' --data-binary 'Hello from A'
curl -fsS 'http://127.0.0.1:8082/rooms/lounge/messages?limit=10'
```

### Send a WebSocket message

With Node.js 24, this joins the same room on B, sends one text frame and prints the message from the shared stream. It requires no npm packages.

```sh
node -e '
const ws = new WebSocket("ws://127.0.0.1:8082/rooms/lounge/ws?user=lin");
ws.onopen = () => ws.send("Hello from B");
ws.onmessage = e => { console.log(JSON.parse(e.data)); ws.close(); };
'
```

Stop the stack with `docker compose down`. The named Redis volume preserves history. Adding `--volumes` deletes that history.

## API

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/health` | Returns 200 and `{"status":"ok"}` when Redis responds, otherwise 503. |
| POST | `/rooms/{room}/messages` | Requires `X-User`, `Content-Type: text/plain`, and `Content-Length`. Returns 201 with the stored message. |
| GET | `/rooms/{room}/messages?limit=50&after=0-0` | Returns a JSON array in ascending stream order. Both parameters are optional. |
| GET with WebSocket upgrade | `/rooms/{room}/ws?user=ada&after=0-0` | Requires `user`. Send plain UTF-8 text. Receive one JSON message per event, including your own messages. |

Room and user names are case-sensitive and contain 1–32 ASCII letters, digits, underscores or hyphens. The first publish creates a room. Message text must contain non-whitespace and fit in 4,096 UTF-8 bytes. HTTP requests use one connection each, with an 8 KiB header limit and no chunked bodies.

All three message operations use the same response object. For example,

```json
{"id":"1798136472806-0","room":"lounge","user":"ada","text":"Hello from A"}
```

Keep the complete ID as a string. It is unique within the room. With no `after`, REST returns the latest page (default 50, range 1–100) and WebSocket begins at the current tail. Supply `after=<id>` to read strictly newer messages. Use `0-0` to start at the oldest retained message. To avoid a gap between loading history and subscribing, open the socket with the last ID received, or `0-0` for an empty room.

Invalid requests produce JSON errors. Status codes include 400 for invalid inputs, 404 for unknown routes, 405 for unsupported methods, 411 for missing length, 413 for large bodies, 415 for unsupported media, 431 for large headers, and 503 for unavailable storage or exhausted connection capacity. WebSocket close codes include 1002 for protocol errors, 1003 for binary frames, 1007 for invalid UTF-8, 1008 for blank messages, 1009 for oversized messages, and 1011 for storage failures.

## Tests

Run `./test.sh` with Docker Compose and Node.js 24. It creates a separate Compose project with ephemeral loopback ports, runs the integration suite, and removes its containers, volume, and local images. No live development stack is required.

- The [Rattle unit executable](src/unit.rt) checks names, message size, cursor syntax, JSON escaping, and the [RFC 6455 handshake](https://www.rfc-editor.org/rfc/rfc6455#section-4.2.2). The Docker build runs it before packaging the service. A cached build reuses the last passing layer.
- The [integration suite](tests/chat.test.mjs) uses Node's built-in HTTP, WebSocket, and TCP clients. It covers pagination, concurrent order, isolation, replay across nodes, malformed frames, fragmentation, retention, and chat node and Redis restarts.
- To run the client tests against a running development stack, use `node --test tests/chat.test.mjs`. This writes to randomly named rooms. The retention and outage tests run only in the disposable project.

## Delivery and limits

[Redis Streams](https://redis.io/docs/latest/commands/xread/) provides the per-room order. A publish uses a single `XADD` with an exact 1,000-entry cap. Readers use `XRANGE` or `XREVRANGE` for history and blocking `XREAD` for live delivery. The service captures the starting cursor before sending the upgrade response. Each subscriber follows its own cursor, so one reader cannot consume another reader's events.

- Reconnecting clients should persist the last processed ID per room and deduplicate by room and ID. A reader that falls behind the retention window can miss events. Retrying a publish after an ambiguous disconnect can create duplicates.
- Redis is a single shared dependency. Append-only persistence is enabled. A Redis outage interrupts all nodes, and a crash can lose recent writes. The number of rooms is unbounded.
- Each node admits up to 128 active requests or sockets. Each WebSocket uses two threads and two Redis connections. This design suits a small local deployment.

## Toolchain

All server code is in [src/](src/main.rt), using [Anthropic Rattle's Rust dialect](https://github.com/anthropics/rattle/blob/main/rattle/tests/dialect/README.md) in `.rt` files. [build.sh](build.sh) invokes the Rattle compiler directly. [Dockerfile](Dockerfile) pins the checksum of an [unofficial Fedora COPR build](https://github.com/anthropics/rattle/issues/1625) of upstream commit `3237c14`. The final container contains only the service executable and runs as an unprivileged user.

[Anthropic describes Rattle as a research preview](https://github.com/anthropics/rattle). This project builds with [`--unproved`](https://github.com/anthropics/rattle/blob/main/rattle/README.md#building-without-proofs). The compiler skips proofs, including memory safety proofs. The test results establish behavior for the scenarios exercised only.
