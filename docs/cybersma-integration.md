# CyberSMA Pulse integration

Blip is retained as the MIT-licensed monitoring engine, but the product is
customized and exposed as **CyberSMA Pulse**. The product code remains in this
independent repository and runs on one Cloudflare Worker + D1.

## Authentication contract

Pulse uses the CyberSMA Platform as the identity and workspace authority. A
user opening `https://pulse-<workspace-slug>.<base-domain>/__pulse_access` is
redirected to the Platform SSO start URL. The Platform returns a one-time
`access` value to `/__sso_callback`; Pulse exchanges it with
`PLATFORM_SSO_VERIFY_URL` using `x-portal-service-token`, then creates a Pulse
session cookie on the Pulse hostname.

Required Worker secrets/vars:

```text
PLATFORM_SSO_START_URL
PLATFORM_SSO_VERIFY_URL
PLATFORM_SSO_SERVICE_TOKEN
CYBERSMA_WORKSPACE_ID       # set per dedicated workspace hostname
PULSE_SESSION_SECRET
PORTAL_SERVICE_TOKEN        # optional alias for the integration health check
```

The verified identity must include `email` and `workspaceId`. If
`CYBERSMA_WORKSPACE_ID` is configured, identities from another workspace are
rejected. Pulse never accepts a workspace id from an unverified browser query.

## Current migration boundary

The upstream engine still reads monitor definitions from `pulse.config.yaml`
at build time. This commit adds the CyberSMA SSO/session and health contracts,
but does not claim the full Portal lifecycle is complete. Monitor definitions,
points, state, incidents and dashboard blobs now use workspace-scoped D1
records; notification routing still inherits the product config until its
workspace settings table is added. The Platform remains the authority for
Product → Release → Plan → License → Deployment; Pulse owns monitor
configuration and check results.

The product dashboard writes monitor configuration through `POST /api/monitors`:

```json
{
  "monitorId": "api-main",
  "deploymentId": "platform-deployment-id",
  "config": { "name": "Main API", "url": "https://example.com/health", "expectedStatus": 200 }
}
```

The Worker stores this row with the authenticated session's `workspaceId` and
the scheduler checks only rows belonging to that workspace. `GET /api/monitors`
lists the same workspace's rows; it never accepts a workspace id from the
browser.

## Health contract

`GET /api/health` returns HTTP 200 with `status: ok`, `product:
website-monitoring`, `contractVersion: 1`, and `deploymentStatus: active` when
the Worker and D1 binding are available. Portal service health is exposed at
`GET /api/integrations/portal/health` and requires the service token header.
