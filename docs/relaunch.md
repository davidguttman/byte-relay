# Relaunch as BounceByte on bouncebyte.dev

State on 2026-12-18, and what is left. Nothing here has been deployed.

## Where things stand

- `relay.thhis.com` (CNAME `apps.thhis.com`, 149.248.18.178, the shared Vultr/Coolify host) is serving the branch `security/node-24.24.0-deployed`: the 2022 code with a newer Node. None of the hardening merged to `main` in November is live. Observed from outside: `/health` returns pid, uptime and memory; `HEAD /:key` opens a stream; `OPTIONS` hangs with no response; 1 MiB bodies; no connection, rate or fanout limits; channel names are written to the application log.
- **The relay gets its own registrable domain, not a `david.app` subdomain** (decided 2026-12-18). Abuse blocklists and browser safe-browsing lists usually act on the whole registrable domain, and `david.app` also carries `share.`, `events.` and other unrelated services. The product is renamed BounceByte and the domain is `bouncebyte.dev` (chosen 2026-12-19; registration and DNS not verified here). `SITE_ORIGIN` defaults to `https://bouncebyte.dev`. `.dev` is HSTS-preloaded, so browsers only ever use HTTPS for it. The repository and npm package are still named `byte-relay`.
- This branch (`relaunch-david-app`) is `main` plus the public pages, trusted-proxy source identification, IPv6 /64 grouping, per-source byte budgets, a daily delivery cap, a reloadable blocklist, and tighter default limits.

## Before switching traffic

1. **Proxy identity.** Find the address Traefik connects from (the Coolify Docker network) and set `TRUSTED_PROXY_CIDRS` to it. Without this the whole service shares one visitor's limits: 20 listeners and 20 requests/second in total. Then confirm from two different networks that each gets its own limits, and that a forged `X-Forwarded-For` sent by a client changes nothing.
2. **Origin not reachable around the proxy.** The container port must not be published on the host.
3. **Access logs.** Check what Traefik logs for this router and how long it is kept. `site/privacy.html` says channel names appear in access logs and deliberately states no retention period. Either add the real one or redact the path for this router and say so.
4. **Edge settings for SSE.** No response buffering or compression on this router, and an idle timeout above the 15 s heartbeat. Check a stream survives 5 minutes through the real proxy.
5. **Blocklist.** Mount a host file into the container and set `BLOCKLIST_FILE` to it, so an address or channel can be blocked by editing one file. It must exist before the first start; empty is fine.
5a. **Contact address.** Set `SITE_CONTACT`. Without it the terms and privacy pages point at the public GitHub issue tracker, which is wrong for abuse and legal notices.
6. **Terms.** Not reviewed by a lawyer. There is no governing-law clause; add one if wanted. The operator is named as "Superstruct"; replace with the full registered entity name if it has a suffix.
7. **Deploy source.** Point the Coolify app at `main` once this is merged. Pick one build path (the deployed branch's commit message says Nixpacks; not confirmed in Coolify). `nixpacks.toml` on `main` pins Node 24.22.1 while the deployed branch pins 24.24.0. Bring the pin on `main` up to the patched release in both `nixpacks.toml` and the `Dockerfile` (with its checksum) before deploying, or the relaunch downgrades Node.
8. **Monitoring.** An uptime check on `/health`, and a count of 429s at the edge.

## Switching

1. Deploy the new build to the existing app, keeping `relay.thhis.com` attached. Existing clients keep working; the differences they can see are listed under "Compatibility changes" in `SECURITY.md` (16 KiB bodies, 20 listeners per channel, 5-minute connection lifetime, limits and 429s). Anything currently sending bodies over 16 KiB through `relay.thhis.com` will start getting 413; there is no usage data to say whether anything does.
2. Add the new domain as a second domain on the same app, create the DNS record, wait for the certificate, and set `SITE_ORIGIN`.
3. Verify on the new name: home page, live demo, the two `curl` commands from the home page, `/health`.
4. Keep `relay.thhis.com` as an alias with no redirect. A redirect would break `POST` clients and existing `EventSource` URLs for no gain.

## Abuse and bandwidth

Measured with real sockets, defaults, one address holding 20 listeners and posting maximum-size messages as fast as it is allowed for 6 seconds, with a second address exchanging small messages alongside:

| Build | Abusive address pulled | Bystander's small messages |
| --- | --- | --- |
| `main` before these changes (64 KiB bodies) | 9.2 MiB/s, the entire shared budget | 12 of 12 delivered |
| this branch (16 KiB bodies) | 0.21 MiB/s over the 6 s including its burst; 64 KiB/s sustained | 12 of 12 delivered |

The bystander's small messages got through in both runs, because a tiny message fits in whatever is left of a token bucket; a bystander sending large messages on `main` would have been refused. What the change does is stop one address from taking the shared budget and running up bandwidth. Worst-case egress is now 50 GiB a day (`DAILY_FANOUT_BYTES`) instead of roughly 690 GiB.

Not addressed in code: a distributed flood from many addresses (needs a network-level service in front, which would also see all traffic and change the privacy page), and use as a live command channel for malware (nothing is inspected; the blocklist and the abuse address are the response).

## Capacity

Measured before the per-source budgets were added, with limits raised to their maximums, one process, loopback, Node 26, a 32-core desktop (so: an upper bound on a small VPS, and no TLS or proxy in the path):

| Scenario | Result |
| --- | --- |
| 10,000 idle subscribers | about 20 KB of process memory each (about 200 MB), plus kernel socket buffers |
| 950 messages/s of 4 KB to 2 listeners each | 9% of one core, p99 1.7 ms, all delivered |
| 900 messages/s to 100 listeners each (90,000 deliveries/s) | 58% of one core, p99 41 ms, all delivered |
| 300 messages/s to 1,000 listeners each | saturated at about 137,000 deliveries/s; publishes queued for seconds |

One process therefore handles roughly 100,000 deliveries per second and its configured ceiling of 10,000 connections with room to spare. `config.js` caps a process at 10,000 connections and 10,000 requests/second on purpose.

Going past one process does not need Redis or any shared bus. Nothing is stored and channels are independent, so the service shards by channel name: run N identical processes and have the edge route each request by a consistent hash of the URL path, so every subscriber and publisher of a channel lands on the same process. Limits stay per process. What that requires:

- an edge that can hash on path (Traefik cannot do this out of the box; HAProxy, nginx `hash $uri consistent`, or Envoy can);
- a dedicated host or hosts, since the current one is shared with about 28 other resources behind one Traefik and one nginx stream;
- file-descriptor and conntrack limits raised to match;
- accepting that a shard restart drops that shard's subscribers, who reconnect.

At that point the limits are bandwidth, the cost of open connections at the proxy, and abuse, not the relay code.
