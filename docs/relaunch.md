# BounceByte: how it is deployed

Live since 2026-12-19 at `https://bouncebyte.dev`. `relay.thhis.com` is the same app under its old name and stays as an alias. Everything below was read from the running system on that date.

## Where it runs

- Coolify at `cool.spa.sh`, project `apps`, environment `production`, application `byte-relay` (uuid `fg4c4048o88gwooco0ok4g4c`), on the shared Vultr host 149.248.18.178 (4 cores, 8 GB, about 30 containers). One container, one process.
- Source: `davidguttman/byte-relay`, branch `main`. Build strategy is **Dockerfile** (it was Nixpacks; under Nixpacks the container ran Node 24.10.0 regardless of the pin in `nixpacks.toml`). The container runs Node 24.24.0 as the unprivileged user `relay`.
- Domains on the app: `bouncebyte.dev`, `www.bouncebyte.dev`, `relay.thhis.com`, and the generated `*.spa.sh` name. Certificates are issued by the shared Traefik automatically.
- DNS for `bouncebyte.dev` is at Namecheap (their nameservers): A records for `@` and `www` to 149.248.18.178, TTL 300. Nothing else is in the zone.
- No port is published on the host; the container is reachable only through Traefik on the `coolify` Docker network.

## Settings

| Setting | Value | Why |
| --- | --- | --- |
| `TRUSTED_PROXY_CIDRS` | `10.0.1.0/24,fddd:adca:aba2::/64` | The `coolify` Docker network that Traefik connects from. Traefik's own address (10.0.1.3 today) is not fixed, so the network is listed. Every other container on that network is therefore also trusted to state a client address |
| `BLOCKLIST_FILE` | `/etc/bouncebyte/blocklist.txt` | Host directory `/data/coolify/bouncebyte` is mounted at `/etc/bouncebyte` |
| `SITE_CONTACT` | not set | Terms, privacy and FAQ point at the GitHub issue tracker until it is |
| everything else | defaults | See the README table |

Host nginx passes the real client address to Traefik with PROXY protocol, and Traefik puts it in `X-Forwarded-For`. If that chain changes, per-visitor limits change with it.

## Blocking an address or a channel

On the host, edit `/data/coolify/bouncebyte/blocklist.txt`: one entry per line, an address, a CIDR, or `channel:<name>`. Write in place (do not replace the directory). The relay picks it up within 5 seconds and logs `Blocklist reloaded`; a bad line logs `Blocklist reload failed; keeping previous list` and changes nothing. `/health` is exempt from the blocklist and from all limits.

## Deploying

Merging to `main` fires a Coolify webhook deployment. (Webhook deployments failed while the app was on Nixpacks, which is why the November hardening never went live; they work on the Dockerfile build.)

The app is set to **Consistent name (no rolling updates)** under Advanced > Container naming. A deploy builds the new image, stops the old container, then starts the new one. There is a short window where requests fail with a gateway error instead of two containers answering at once. Two containers at once is worse for a relay: a publisher on one cannot reach a listener on the other, and still gets a 201. The process handles SIGTERM, so the stop itself takes well under a second; without the handler Node as PID 1 ignored the signal and each stop waited out the full grace period. Every deploy disconnects all listeners, who reconnect, and resets the daily delivery counter.

### Why not rolling deploys with a shared bus

Tried on 2026-12-19 and removed. A Redis pub/sub bridge between the old and new containers worked: through a rolling deploy all 419 test publishes returned 201, and messages published to one container reached a listener on the other during the 6 seconds both were serving. The rolling deploy itself was the problem. After Coolify removed the old container, Traefik kept it in its server list for another second or two; a request sent to that address got no answer, Traefik waited 30 s and returned 504. The test listener's reconnect landed in that window and it missed 30 s of messages. Traefik here has no health checks, connect timeout or retries configured for this app, and fixing that means either proxy-wide settings (which restart the proxy for every site) or hand-managed routing labels. Stop-then-start has a shorter, immediate, retryable failure, so it is the setting in use. The bridge code is in history as PR #5 if this is revisited.

Under Advanced, "Build arguments" is set to **Managed manually in Dockerfile**, so environment variables are not passed into image builds.

## Verified on the live site, 2026-12-19

- A stream through nginx and Traefik received its first bytes immediately, a heartbeat every 15 s, a published message within the same second, and was closed by the relay at 301 s.
- With 20 connections open from one address, connections from that address claiming 21 different addresses in `X-Forwarded-For` were refused once the total reached 20. A request from another address at the same time succeeded.
- Adding an address to the blocklist cut its open connections and returned 403 within 4 s; removing it restored access within 2 s. Another address was unaffected throughout.
- The home page demo round-trips in a browser with no console errors and no third-party requests.
- `HEAD` on a channel returns 405, `OPTIONS` answers in under 100 ms, `/health` returns only `{"status":"ok"}`, bodies over 16 KiB return 413.

## Logs

- The relay writes nothing about requests. Its only log lines are the blocklist messages and fixed startup failures.
- Traefik writes a JSON access log for every site on the host to `/data/coolify/proxy/access.log`, including client address, request path (the channel name), user agent and `X-Forwarded-For`. A sidecar rotates it by size and keeps 5 compressed files; on 2026-12-19 that covered three days. Dropping the path from the access log is a Traefik-wide setting that restarts the proxy for every site, so it has not been changed.
- Container output from apps with a log drain enabled is forwarded to Axiom. The relay's output contains no addresses, channel names or payloads.

## Not done

- No contact address (`SITE_CONTACT`).
- The terms name the operator as "Superstruct" without a registered suffix, have no governing-law clause, and have not been reviewed by a lawyer.
- No uptime monitor on `/health` and no alert on 429 volume.
- No memory or CPU limit on the container.
- The daily delivery cap is counted in memory and resets on restart.
- The repository and npm package are still named `byte-relay`.

## Abuse and bandwidth

Measured with real sockets, defaults, one address holding 20 listeners and posting maximum-size messages as fast as it is allowed for 6 seconds, with a second address exchanging small messages alongside:

| Build | Abusive address pulled | Bystander's small messages |
| --- | --- | --- |
| before the per-source budgets (64 KiB bodies) | 9.2 MiB/s, the entire shared budget | 12 of 12 delivered |
| now (16 KiB bodies) | 0.21 MiB/s over the 6 s including its burst; 64 KiB/s sustained | 12 of 12 delivered |

The bystander's small messages got through in both runs, because a tiny message fits in whatever is left of a token bucket; a bystander sending large messages would have been refused before. Worst-case egress is 50 GiB a day (`DAILY_FANOUT_BYTES`) instead of roughly 690 GiB.

Not addressed in code: a distributed flood from many addresses (needs a network-level service in front, which would also see all traffic and change the privacy page), and use as a live command channel for malware (nothing is inspected; the blocklist and the abuse address are the response).

## Capacity

Measured locally before the per-source budgets were added, with limits raised to their maximums, one process, loopback, Node 26, a 32-core desktop (so: an upper bound on this 4-core host, and no TLS or proxy in the path):

| Scenario | Result |
| --- | --- |
| 10,000 idle subscribers | about 20 KB of process memory each (about 200 MB), plus kernel socket buffers |
| 950 messages/s of 4 KB to 2 listeners each | 9% of one core, p99 1.7 ms, all delivered |
| 900 messages/s to 100 listeners each (90,000 deliveries/s) | 58% of one core, p99 41 ms, all delivered |
| 300 messages/s to 1,000 listeners each | saturated at about 137,000 deliveries/s; publishes queued for seconds |

The defaults cap one process at 1,000 connections and 200 requests/second; `config.js` allows up to 10,000 of each.

Going past one process does not need Redis or any shared bus. Nothing is stored and channels are independent, so the service shards by channel name: run N identical processes and have the edge route each request by a consistent hash of the URL path, so every subscriber and publisher of a channel lands on the same process. Limits stay per process. What that requires:

- an edge that can hash on path (Traefik cannot do this out of the box; HAProxy, nginx `hash $uri consistent`, or Envoy can);
- a dedicated host or hosts, since this one is shared;
- file-descriptor and conntrack limits raised to match;
- accepting that a shard restart drops that shard's subscribers, who reconnect.
