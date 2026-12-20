# BounceByte

Formerly Byte Relay. The repository and package are still named `byte-relay`.

A small, **anonymous, single-process, best-effort broadcast relay**. A GET subscribes to a channel over Server-Sent Events (SSE); a POST broadcasts its raw body to currently connected subscribers of the same channel. CORS is deliberately open. **Channel keys are not authentication.** Read [SECURITY.md](SECURITY.md) before exposing it publicly.

## Run and test

Use Node `>=24.24.0 <25` (deployment pins `24.24.0`):

```sh
npm ci --ignore-scripts
npm test
npm audit
npm start
```

`npm test` uses native `node:test` with mocked requests/responses and in-memory streams: no listeners, ports, live service requests, or supertest. Import `createApp` from `app.js` without listening; call `app.locals.relay.close()` to release its one maintenance timer and all requests/subscriptions. `index.js` only starts HTTP when run directly.

## Protocol

- `GET /:key`: SSE, immediate `:ok` comment, periodic heartbeat comments, UTF-8 `data:` events. Clients must reconnect after the maximum connection lifetime or any disconnect. There are no IDs or replay. `/health` is reserved.
- `POST /:key`: any content type, including absent content type; body bytes are decoded as UTF-8 (invalid sequences become U+FFFD), **not a binary-transparent transport**. Encode binary yourself. Empty body sends an empty data event. CR/LF lines are individually prefixed, not interpreted as SSE fields.
- `201`: accepted for best-effort delivery, including when there are zero subscribers. It is **not** a delivery acknowledgment; slow subscribers may be disconnected during fanout.
- `GET /health`: exactly this path (optional query ignored), `{ "status": "ok" }`. No PID, memory, uptime or channel information. Not a readiness/capacity guarantee.
- OPTIONS preflight: open origin, `GET, POST, OPTIONS`, allows `Content-Type`; no credentials. Preflights consume admission limits.
- Keys are one URL path parameter, decoded by Express, up to 256 UTF-8 bytes by default, without C0/C1 control characters. Ordinary existing keys remain valid, including `error`, `newListener`, `removeListener`, Unicode and punctuation. No forced new format. Routes are case-sensitive and do not accept trailing slashes. Query strings are ignored and query parsing is disabled.
- `400` invalid input/path; `404` unknown route; `405` unsupported method (including HEAD); `408` body deadline; `413` body too large; `415` non-identity content encoding; `403` source or channel is blocklisted; `429` rate/capacity/budget exhausted; `503` closing. Compressed POST bodies are never inflated. Failures return fixed text, not keys, payloads, stacks or internals; rejected requests close HTTP keep-alive.

## Documentation pages

The process serves its own public pages from `site/`, loaded into memory at startup: `/` (home, with a live demo), `/about/faq`, `/about/terms`, `/about/privacy`, plus `/about/site.css`, `/about/demo.js` and `/robots.txt`. Channels are exactly one path segment, so `/` and everything under `/about/` never collided with a channel. `/robots.txt` and `/favicon.ico` are the only single-segment names removed from the channel namespace. Pages are GET-only, pass through the same admission limits as everything else, use a strict Content-Security-Policy (no inline script or style, no third-party requests), and print the limits the process is actually configured with. `{{TOKEN}}` placeholders in `site/*.html` are filled from configuration; an unknown token fails startup. When the terms or privacy text changes, update `UPDATED` in `site.js`.

## Limits and configuration

Environment variables only: `.env` is not loaded automatically. All values below must be plain **positive decimal integers** within `config.js` upper bounds; empty, zero, negative, fractional, non-finite, exponential and oversized values fail startup. Unknown environment names are ignored. Limits are **per process**, not cluster-wide.

| Variable | Default | Meaning |
| --- | ---: | --- |
| `PORT` | 3000 | HTTP listen port (1–65535) |
| `MAX_KEY_BYTES` | 256 | Decoded channel UTF-8 bytes |
| `MAX_BODY_BYTES` | 16384 | Raw POST bytes, checked before encoding/fanout |
| `MAX_CONNECTIONS` | 1000 | Active SSE subscriptions |
| `MAX_CONNECTIONS_PER_SOURCE` | 20 | SSE subscriptions per socket peer IP |
| `MAX_CONNECTIONS_PER_CHANNEL` | 20 | SSE subscribers per key |
| `MAX_REQUESTS` | 100 | Inflight non-health requests, separate from SSE |
| `MAX_REQUESTS_PER_SOURCE` | 10 | Inflight requests per socket peer IP |
| `GLOBAL_REQUESTS_PER_SECOND` | 200 | Global token bucket refill and burst capacity |
| `REQUESTS_PER_SOURCE_PER_SECOND` | 5 | Sustained requests per source |
| `REQUEST_BURST_PER_SOURCE` | 20 | Request burst per source (at least the sustained rate) |
| `SOURCE_BODY_BYTES_PER_SECOND` | 32768 | Uploaded bytes per source; burst is this or one maximum body, whichever is larger |
| `SOURCE_FANOUT_BYTES_PER_SECOND` | 65536 | Sustained delivered bytes charged to a publisher: encoded message size times listeners |
| `SOURCE_FANOUT_BURST_BYTES` | 1048576 | Burst for the same budget. A single message costing more than this can never be sent |
| `MAX_RATE_SOURCES` | 10000 | Rate-tracking entries; full table rejects new sources |
| `GLOBAL_BODY_BYTES_PER_SECOND` | 1048576 | Ingress byte token bucket, including chunked bodies |
| `GLOBAL_FANOUT_BYTES_PER_SECOND` | 8388608 | Encoded SSE byte budget multiplied by fanout |
| `DAILY_FANOUT_BYTES` | 53687091200 | Delivered bytes per UTC day (50 GiB). When reached, publishing returns 429 until 00:00 UTC; listeners and heartbeats continue. Held in memory, so a restart resets it |
| `MAX_BACKLOG_BYTES` | 524288 | Per-response write backlog plus next frame bound |
| `HEARTBEAT_MS` | 15000 | Heartbeat interval |
| `MAX_CONNECTION_MS` | 300000 | Maximum subscription lifetime |
| `BODY_TIMEOUT_MS` | 10000 | Absolute admitted-request deadline |
| `HEADERS_TIMEOUT_MS` | 10000 | Bootstrap HTTP header deadline |

Three optional non-numeric settings, also validated at startup:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TRUSTED_PROXY_CIDRS` | empty (trust nothing) | Up to 16 comma-separated addresses/CIDRs of reverse proxies whose `X-Forwarded-For` is believed. IPv4 shorter than /8 and IPv6 shorter than /32 are refused |
| `BLOCKLIST_FILE` | empty (no blocklist) | Absolute path to a blocklist file, re-read within 5 seconds of a change |
| `REDIS_URL` | empty (no bridge) | `redis://` or `rediss://` URL of a Redis used only to pass messages between relay processes. Contains a password; never logged |
| `SITE_ORIGIN` | `https://bouncebyte.dev` | Origin shown in documentation page examples |
| `SITE_CONTACT` | empty (links to the issue tracker) | Abuse/contact email shown on the documentation pages |

A "source" for per-source limits is an IPv4 address or an IPv6 /64.

### Bridge between processes

Two relay processes do not share channels. That matters during a rolling deploy, when the old and new containers both serve for about a minute: a message published to one would not reach listeners on the other. With `REDIS_URL` set, every accepted message is also published to one Redis pub/sub channel (`bouncebyte:v1`) and each process delivers what the other accepted, applying its own blocklist and budgets. A process always delivers to its own listeners directly, so the bridge is never in that path: if Redis is down, slow or misconfigured, nothing is queued, nothing fails, and the relay behaves as it does with no bridge (a fixed line is logged on each change of state). Limits are per process, so they are effectively doubled while two processes overlap. Redis needs no persistence. The client library adds about 60 MB to the process's resident memory. This is for deploy overlap, not for scaling out: every message crosses one Redis, so prefer sharding by channel name for that.

### Abuse controls

Three layers, from narrow to broad. **Per source:** requests, uploaded bytes and delivered bytes are each metered per source, and delivery is charged to the publisher, so one heavy user runs out of their own budget and gets 429s while everyone else is unaffected. **Global per second:** the shared request, ingress and fanout buckets bound instantaneous load. **Global per day:** `DAILY_FANOUT_BYTES` bounds the bandwidth bill; at the defaults the worst case is 50 GiB a day, about 1.5 TiB a month. A publish refused by any one budget spends nothing from the others. Documentation pages are not counted against the daily cap; they are bounded by the request limits.

**Blocklist.** `BLOCKLIST_FILE` holds one entry per line: an address, a CIDR, or `channel:<name>`; `#` starts a comment line. Blocked sources get 403 on everything before spending any shared budget; blocked channels get 403 on subscribe and publish. Loading a new list immediately disconnects anything it covers. The file must exist at startup (it may be empty) and an invalid file fails startup; an invalid edit later is ignored and the previous list stays in force, with a fixed message on stderr. IPv4 ranges broader than /8 and IPv6 broader than /16 are refused, and IPv6 entries narrower than /64 are widened to /64. Up to 10,000 entries. In a container, mount the file from the host so it can be edited without a rebuild.

Token buckets permit a burst of up to one second of capacity, not strict fixed-window counts. Source rate entries expire after one idle second (the bucket refill period). Maintenance runs at most once a second; body/lifetime deadlines may therefore overrun by up to a second. A heartbeat is skipped if the fanout budget is exhausted. Initial `:ok` frames are bounded by admission and connection caps.

The relay serializes a message **once** and budgets its actual encoded UTF-8 length times subscribers, before any delivery. Newline-heavy or invalid UTF-8 input can expand significantly. No application-side slow-reader queue exists: a `write()` returning false retains its already-accepted frame in Node's bounded writable backlog and waits for `drain`. Another publication or heartbeat before drain disconnects that subscriber without adding more data. A frame that would exceed the existing backlog plus next-frame cap also disconnects it, and the connection lifetime bounds stalled subscriptions. This deliberately favors bounded resource use over reliable delivery. Choose body, backlog, fanout and connection limits together; increasing them increases the worst-case memory and bandwidth footprint.

Bootstrap also limits HTTP headers to 8 KiB/50 fields, keep-alive idle time to 5 seconds, requests per socket to 100, and TCP connections to `MAX_CONNECTIONS + MAX_REQUESTS + 10`. These are not substitutes for edge controls, especially for incomplete uploads, health floods and distributed attackers.

## Deployment

- Nixpacks retains the checksum-pinned upstream Node 24.24.0 Linux x64 download; installs use `npm ci --omit=dev --ignore-scripts`.
- CapRover uses the checked-in `Dockerfile` via `captain-definition` `dockerfilePath`, not an obsolete Node 18 template. The Dockerfile checks the **same Node checksum**, installs locked dependencies without scripts, copies only runtime source, and runs as UID 10001. This Dockerfile is intentionally **amd64 only**. Its Debian OS base is a maintained tag, not digest-pinned: scan and refresh base packages as part of release operations. The allowlist `.dockerignore` excludes credentials and artifacts from build context.
- One process in normal operation: channels, limits and subscriptions are in memory, and budgets are never shared between processes. The optional Redis bridge (above) shares broadcasts only, for the overlap during a rolling deploy.
- Terminate TLS at a trusted reverse proxy; disable response buffering/compression for SSE; allow long-lived responses but set connection/header/upload deadlines, body limits, and global/per-client rate/concurrency limits. Set the edge idle timeout above `HEARTBEAT_MS`, allowing for skipped heartbeats under budget pressure. Enforce edge limits on `/health` too.
- **Proxy trust is off by default.** Quotas use `req.socket.remoteAddress`, never user-controlled `X-Forwarded-For`. Behind a proxy with no trust configured, **all of its clients share one source's quotas** (20 subscriptions and 20 requests/second for everyone combined, at defaults). Set `TRUSTED_PROXY_CIDRS` to the proxy's address or narrow network: `X-Forwarded-For` is then honored only on connections from those addresses and is read right to left, taking the first hop that is not a listed proxy, so a client cannot choose its identity by sending its own header. Missing or malformed headers fall back to the proxy's shared bucket. This is only correct if the listed proxy appends the real peer address and the origin is not reachable around it. Express `trust proxy` stays false; there is no trust-everything switch.
- Restrict direct origin access to the proxy where appropriate. Configure edge access logs to omit/redact paths/query strings, and disable request/response body capture in proxies/APM. The app never logs keys/payloads, but URLs also reach browser history, intermediaries and infrastructure.
- Set memory/CPU/file-descriptor/bandwidth budgets and monitor disconnects/429s at the edge without logging channel names. Reassess defaults against actual capacity and shared-NAT/proxy traffic.

The source hardening and dependency audit are not a public-safety certificate. Container build, TLS/proxy settings, production capacity and runtime behavior must be verified in the deployment environment before release.
