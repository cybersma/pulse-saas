# CyberSMA Pulse repository instructions

## Repository identity

- This repository is the independent CyberSMA Pulse product:
  website/API monitoring, status pages, probes, incidents and notifications.
- `cybersma-platform` is the separate product-neutral control plane. It owns
  catalog, subscription, license, deployment, lifecycle, usage and audit; it is
  not a container for Pulse source code.
- `cybersma-mail` and `it-asset` are separate product repositories.
- Read `README.md` and relevant docs before changing code. If a task crosses the
  product/control-plane boundary, consult
  `cybersma-platform/docs/CYBERSMA_WORKSPACE.md`.

## Access and change boundaries

- Verify the current machine's GitHub and Cloudflare access; do not assume
  credentials are portable between machines.
- Never commit or print tokens, `.env`, `.dev.vars`, private keys, customer
  data or generated runtime state.
- A normal GitHub push runs CI and is not itself a production deployment.

## Release synchronization

- The Platform automatically reads the latest non-draft GitHub Release and
  publishes the matching catalog release, including its immutable tag/ref and
  changelog. Use one semantic version across the GitHub tag, Cloudflare
  deployment, `Release & Catalog`, `Dự án SaaS` and Portal Deployments.
- After deployment, verify the Pulse health contract and confirm all three
  Platform views show the same version. A runtime deployment without a
  published catalog release is incomplete.
- Do not modify the platform repository, customer infrastructure or GitHub
  settings unless the task explicitly requests that scope.

## SaaS contract

Pulse is accessed through the control-plane flow:

```text
Catalog → Subscription → License → Deploy → Health check → Pulse dashboard
```

Deployment state must come from the authoritative product health check, not from
the existence of a hostname, DNS record or database row. Product configuration
belongs in the Pulse dashboard; Portal deployment state is not a substitute for
product configuration.
