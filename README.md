# CYBERSMA Pulse SaaS

Pulse is the product runtime and customer configuration surface for CYBERSMA
Website Monitoring. The Portal remains the control plane for subscriptions,
licenses, deployments and lifecycle operations.

Each workspace is addressed at pulse-<workspace-slug>.<base-domain>. The base
domain and platform URL are managed in `config/cybersma-pulse.json` and passed
to the Worker as `BASE_DOMAIN` and `PLATFORM_URL`; they must not be hardcoded
in runtime logic.
The MVP uses the shared CYBERSMA D1 database and creates no per-customer
Cloudflare resources.

Run npm run check to validate and wrangler deploy to publish.
