# Relaunch as relay.david.app

State on 2026-12-18, and what is left. Nothing here has been deployed.

## Where things stand

- `relay.thhis.com` (CNAME `apps.thhis.com`, 149.248.18.178, the shared Vultr/Coolify host) is serving the branch `security/node-24.24.0-deployed`: the 2022 code with a newer Node. None of the hardening merged to `main` in November is live. Observed from outside: `/health` returns pid, uptime and memory; `HEAD /:key` opens a stream; `OPTIONS` hangs with no response; 1 MiB bodies; no connection, rate or fanout limits; channel names are written to the application log.
- `relay.david.app` has no DNS record yet. `david.app` has no MX record, so no `@david.app` mailbox exists.
- This branch (`relaunch-david-app`) is `main` plus the public pages, trusted-proxy source identification, and IPv6 /64 grouping.

## Before switching traffic

1. **Proxy identity.** Find the address Traefik connects from (the Coolify Docker network) and set `TRUSTED_PROXY_CIDRS` to it. Without this the whole service shares one visitor's limits: 20 listeners and 20 requests/second in total. Then confirm from two different networks that each gets its own limits, and that a forged `X-Forwarded-For` sent by a client changes nothing.
2. **Origin not reachable around the proxy.** The container port must not be published on the host.
3. **Access logs.** Check what Traefik logs for this router and how long it is kept. `site/privacy.html` says channel names appear in access logs and deliberately states no retention period. Either add the real one or redact the path for this router and say so.
4. **Edge settings for SSE.** No response buffering or compression on this router, and an idle timeout above the 15 s heartbeat. Check a stream survives 5 minutes through the real proxy.
5. **Contact address.** Set `SITE_CONTACT`. Without it the terms and privacy pages point at the public GitHub issue tracker, which is wrong for abuse and legal notices.
6. **Terms.** Not reviewed by a lawyer. There is no governing-law clause; add one if wanted. The operator is named as "Superstruct"; replace with the full registered entity name if it has a suffix.
7. **Deploy source.** Point the Coolify app at `main` once this is merged. Pick one build path (the deployed branch's commit message says Nixpacks; not confirmed in Coolify). `nixpacks.toml` on `main` pins Node 24.22.1 while the deployed branch pins 24.24.0. Bring the pin on `main` up to the patched release in both `nixpacks.toml` and the `Dockerfile` (with its checksum) before deploying, or the relaunch downgrades Node.
8. **Monitoring.** An uptime check on `/health`, and a count of 429s at the edge.

## Switching

1. Deploy the new build to the existing app, keeping `relay.thhis.com` attached. Existing clients keep working; the differences they can see are listed under "Compatibility changes" in `SECURITY.md` (64 KiB bodies, 5-minute connection lifetime, limits and 429s).
2. Add `relay.david.app` as a second domain on the same app, create the DNS record, wait for the certificate.
3. Verify on the new name: home page, live demo, the two `curl` commands from the home page, `/health`.
4. Keep `relay.thhis.com` as an alias with no redirect. A redirect would break `POST` clients and existing `EventSource` URLs for no gain.

## Capacity

Measured on this branch's relay code, one process, loopback, Node 26, a 32-core desktop (so: an upper bound on a small VPS, and no TLS or proxy in the path):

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
