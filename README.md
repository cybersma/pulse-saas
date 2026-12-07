# CYBERSMA Pulse SaaS

Pulse is the product runtime and customer configuration surface for CYBERSMA
Website Monitoring. The Portal remains the control plane for subscriptions,
licenses, deployments and lifecycle operations.

Each workspace is addressed at pulse-<workspace-slug>.cybersma.site.
The MVP uses the shared CYBERSMA D1 database and creates no per-customer
Cloudflare resources.

Run npm run check to validate and wrangler deploy to publish.
