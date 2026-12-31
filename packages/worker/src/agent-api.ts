/**
 * CyberSMA Pulse Local Agent APIs & OS installer endpoints.
 *
 *   Public installers & R2 artifact proxy (no auth; token passed via CLI flag):
 *     GET  /agent/install.ps1        Windows Server PowerShell service installer
 *     GET  /agent/install.sh         Linux systemd service installer
 *     GET  /agent/download/:file     Latest binary/MSI/checksums from R2
 *     GET  /agent/download/:ver/:file Versioned binary/MSI/checksums from R2
 *
 *   Agent runtime APIs (Authorization: Bearer pla_...):
 *     GET  /api/agent/jobs           Fetch enabled LAN monitor jobs for this agent
 *     POST /api/agent/report         Submit probe results & receive updated job list
 *
 *   Admin CRUD APIs (Workspace SSO Admin session):
 *     GET    /api/agents
 *     POST   /api/agents
 *     PATCH  /api/agents/:id
 *     POST   /api/agents/:id/rotate
 *     DELETE /api/agents/:id
 */

import type {
  AgentCreateResponse,
  AgentInstallCommands,
  AgentJobsResponse,
  AgentListResponse,
} from "@blip/shared";
import { canManageConfig, getSession, type Session } from "./auth.js";
import type { Env } from "./env.js";
import {
  AGENT_POLL_INTERVAL_SEC,
  buildAgentJobSites,
  ingestAgentReport,
} from "./probe-runner.js";
import { isWorkspaceUnlimitedSaasLimits } from "./usage-reporter.js";
import {
  authenticateAgentToken,
  configEncryptionKey,
  createWorkspaceAgent,
  deleteWorkspaceAgent,
  listWorkspaceAgents,
  listWorkspaceMonitors,
  loadWorkspaceRuntime,
  rotateWorkspaceAgentToken,
  touchAgentHeartbeat,
  updateWorkspaceAgent,
  workspaceAgentLimit,
} from "./runtime-config.js";
import { iso } from "./time.js";
import { validateAgentName, validateAgentReport } from "./validation.js";

const AGENT_ARTIFACTS = new Map<string, string>([
  ["pulse-agent-windows-amd64.exe", "application/octet-stream"],
  ["pulse-agent-windows-amd64.msi", "application/x-msi"],
  ["pulse-agent-linux-amd64", "application/octet-stream"],
  ["pulse-agent-linux-arm64", "application/octet-stream"],
  ["checksums.txt", "text/plain; charset=utf-8"],
]);
const AGENT_VERSION_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function textScript(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function requireAdmin(session: Session | null): Response | null {
  if (!session) return json({ error: "Authentication required" }, 401);
  if (!canManageConfig(session)) {
    return json({ error: "Admin permissions are required to manage Local Agents" }, 403);
  }
  return null;
}

function sessionWorkspaceId(session: Session): string {
  return session.workspaceId?.trim() || "legacy";
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1]! : null;
}

function buildInstallCommands(origin: string, token: string): AgentInstallCommands {
  const cleanOrigin = origin.replace(/\/$/, "");
  const msiUrl = `${cleanOrigin}/agent/download/pulse-agent-windows-amd64.msi`;
  return {
    windowsPowerShell: `& ([scriptblock]::Create((irm "${cleanOrigin}/agent/install.ps1"))) -Token "${token}"`,
    windowsMsiUrl: msiUrl,
    windowsMsiCommand: `msiexec /i pulse-agent-windows-amd64.msi PULSE_URL="${cleanOrigin}" PULSE_TOKEN="${token}" /qn`,
    linuxShell: `curl -fsSL "${cleanOrigin}/agent/install.sh" | sudo bash -s -- --token "${token}"`,
    dockerCommand: `docker run -d --name cybersma-pulse-agent --restart unless-stopped -e PULSE_URL="${cleanOrigin}" -e PULSE_TOKEN="${token}" ghcr.io/cybersma/pulse-agent:latest`,
    uninstallWindows: `& ([scriptblock]::Create((irm "${cleanOrigin}/agent/install.ps1"))) -Uninstall`,
    uninstallLinux: `curl -fsSL "${cleanOrigin}/agent/install.sh" | sudo bash -s -- --uninstall`,
  };
}

function renderPowerShellInstaller(defaultOrigin: string): string {
  const safeOrigin = defaultOrigin.replace(/"/g, "");
  return `# CyberSMA Pulse Local Agent — Windows Server Installer
# Usage (PowerShell as Administrator):
#   & ([scriptblock]::Create((irm "${safeOrigin}/agent/install.ps1"))) -Token "pla_..."
#   & ([scriptblock]::Create((irm "${safeOrigin}/agent/install.ps1"))) -Uninstall

[CmdletBinding()]
param(
  [string]$Token = "",
  [string]$ServerUrl = "${safeOrigin}",
  [string]$Version = "latest",
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$ServiceName = "CyberSMAPulseAgent"
$DisplayName = "CyberSMA Pulse Local Agent"
$InstallDir  = Join-Path $env:ProgramFiles "CyberSMA\\PulseAgent"
$DataDir     = Join-Path $env:ProgramData "CyberSMA\\PulseAgent"
$ExePath     = Join-Path $InstallDir "pulse-agent.exe"
$ConfigPath  = Join-Path $DataDir "config.json"
$AssetName   = "pulse-agent-windows-amd64.exe"

function Assert-Admin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Please run this script in PowerShell as Administrator."
  }
}

Assert-Admin

if ($Uninstall) {
  Write-Host "Stopping and removing $ServiceName..." -ForegroundColor Cyan
  $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
  if ($svc) {
    if ($svc.Status -ne "Stopped") { Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue }
    sc.exe delete $ServiceName | Out-Null
    Start-Sleep -Seconds 1
  }
  if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }
  if (Test-Path $DataDir)    { Remove-Item -Recurse -Force $DataDir }
  Write-Host "CyberSMA Pulse Local Agent uninstalled." -ForegroundColor Green
  return
}

if ([string]::IsNullOrWhiteSpace($Token)) {
  throw "Missing -Token parameter. Generate an agent token in Pulse Settings -> Local Agents."
}

if ([Net.ServicePointManager]::SecurityProtocol -notmatch "Tls12") {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$CleanUrl = $ServerUrl.TrimEnd("/")
$BaseDownloadUrl = if ($Version -eq "latest") {
  "$CleanUrl/agent/download"
} else {
  "$CleanUrl/agent/download/$Version"
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$TmpExe = Join-Path $env:TEMP "$AssetName"
$TmpSum = Join-Path $env:TEMP "pulse-agent-checksums.txt"

Write-Host "Downloading $AssetName from $BaseDownloadUrl..." -ForegroundColor Cyan
Invoke-WebRequest -UseBasicParsing -Uri "$BaseDownloadUrl/$AssetName" -OutFile $TmpExe
Invoke-WebRequest -UseBasicParsing -Uri "$BaseDownloadUrl/checksums.txt" -OutFile $TmpSum

$ExpectedLine = Get-Content $TmpSum | Where-Object { $_ -match "\\s\\*?$([regex]::Escape($AssetName))$" } | Select-Object -First 1
if (-not $ExpectedLine) {
  throw "Checksum entry for $AssetName not found in checksums.txt."
}
$ExpectedHash = ($ExpectedLine -split "\\s+")[0].Trim().ToUpperInvariant()
$ActualHash = (Get-FileHash -Path $TmpExe -Algorithm SHA256).Hash.ToUpperInvariant()
if ($ActualHash -ne $ExpectedHash) {
  Remove-Item -Force $TmpExe, $TmpSum -ErrorAction SilentlyContinue
  throw "SHA-256 verification failed! Expected $ExpectedHash, got $ActualHash."
}
Write-Host "SHA-256 verified ($ActualHash)." -ForegroundColor Green

$ExistingSvc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($ExistingSvc -and $ExistingSvc.Status -ne "Stopped") {
  Stop-Service -Name $ServiceName -Force
  Start-Sleep -Seconds 1
}

Copy-Item -Path $TmpExe -Destination $ExePath -Force
Remove-Item -Force $TmpExe, $TmpSum -ErrorAction SilentlyContinue

$CleanUrl = $ServerUrl.TrimEnd("/")
$ConfigJson = @{
  serverUrl       = $CleanUrl
  token           = $Token
  pollIntervalSec = 300
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ConfigPath, $ConfigJson, (New-Object System.Text.UTF8Encoding($false)))

# Lock down config.json permissions to SYSTEM and Administrators only
icacls $DataDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" | Out-Null

$BinPath = "\`"$ExePath\`" --config \`"$ConfigPath\`""
if (-not $ExistingSvc) {
  sc.exe create $ServiceName binPath= $BinPath start= auto DisplayName= $DisplayName | Out-Null
} else {
  sc.exe config $ServiceName binPath= $BinPath start= auto DisplayName= $DisplayName | Out-Null
}
sc.exe description $ServiceName "Outbound-only LAN uptime probe agent for CyberSMA Pulse." | Out-Null
sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/15000/restart/30000 | Out-Null

Start-Service -Name $ServiceName
Start-Sleep -Seconds 2
$SvcStatus = (Get-Service -Name $ServiceName).Status

Write-Host ""
Write-Host "CyberSMA Pulse Local Agent installed and running ($SvcStatus)." -ForegroundColor Green
Write-Host "  Server : $CleanUrl"
Write-Host "  Config : $ConfigPath"
Write-Host "  Service: $ServiceName (Automatic restart enabled)"
`;
}

function renderLinuxInstaller(defaultOrigin: string): string {
  const safeOrigin = defaultOrigin.replace(/"/g, "");
  return `#!/usr/bin/env bash
# CyberSMA Pulse Local Agent — Linux systemd Installer
# Usage:
#   curl -fsSL "${safeOrigin}/agent/install.sh" | sudo bash -s -- --token "pla_..."
#   curl -fsSL "${safeOrigin}/agent/install.sh" | sudo bash -s -- --uninstall

set -euo pipefail

SERVER_URL="${safeOrigin}"
TOKEN=""
VERSION="latest"
UNINSTALL=0
SERVICE_NAME="cybersma-pulse-agent"
BIN_PATH="/usr/local/bin/pulse-agent"
CONFIG_DIR="/etc/cybersma-pulse-agent"
CONFIG_PATH="$CONFIG_DIR/config.json"
UNIT_PATH="/etc/systemd/system/\${SERVICE_NAME}.service"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --token) TOKEN="\${2:-}"; shift 2 ;;
    --url|--server-url) SERVER_URL="\${2:-}"; shift 2 ;;
    --version) VERSION="\${2:-}"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Error: please run this installer as root (e.g. via sudo)." >&2
  exit 1
fi

if [[ "$UNINSTALL" -eq 1 ]]; then
  echo "Removing $SERVICE_NAME..."
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$UNIT_PATH"
    systemctl daemon-reload || true
  fi
  rm -f "$BIN_PATH"
  rm -rf "$CONFIG_DIR"
  echo "CyberSMA Pulse Local Agent uninstalled."
  exit 0
fi

if [[ -z "$TOKEN" ]]; then
  echo "Error: missing --token parameter. Generate an agent token in Pulse Settings -> Local Agents." >&2
  exit 1
fi

ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Error: unsupported CPU architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

CLEAN_URL="\${SERVER_URL%/}"
ASSET_NAME="pulse-agent-linux-\${ARCH}"
if [[ "$VERSION" == "latest" ]]; then
  BASE_URL="\${CLEAN_URL}/agent/download"
else
  BASE_URL="\${CLEAN_URL}/agent/download/\${VERSION}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading \${ASSET_NAME} from \${BASE_URL}..."
curl -fsSL "\${BASE_URL}/\${ASSET_NAME}" -o "\${TMP_DIR}/\${ASSET_NAME}"
curl -fsSL "\${BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"

EXPECTED="$(grep -E "[[:space:]]\\*?\${ASSET_NAME}$" "\${TMP_DIR}/checksums.txt" | awk '{print $1}' | head -n1)"
if [[ -z "$EXPECTED" ]]; then
  echo "Error: checksum entry for \${ASSET_NAME} not found in checksums.txt." >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "\${TMP_DIR}/\${ASSET_NAME}" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "\${TMP_DIR}/\${ASSET_NAME}" | awk '{print $1}')"
else
  echo "Error: sha256sum or shasum is required to verify the agent binary." >&2
  exit 1
fi

if [[ "\${ACTUAL,,}" != "\${EXPECTED,,}" ]]; then
  echo "Error: SHA-256 verification failed! Expected $EXPECTED, got $ACTUAL." >&2
  exit 1
fi
echo "SHA-256 verified ($ACTUAL)."

install -m 0755 "\${TMP_DIR}/\${ASSET_NAME}" "$BIN_PATH"
mkdir -p "$CONFIG_DIR"
chmod 0700 "$CONFIG_DIR"

CLEAN_URL="\${SERVER_URL%/}"
cat > "$CONFIG_PATH" <<EOF
{
  "serverUrl": "\${CLEAN_URL}",
  "token": "\${TOKEN}",
  "pollIntervalSec": 300
}
EOF
chmod 0600 "$CONFIG_PATH"

if command -v systemctl >/dev/null 2>&1; then
  cat > "$UNIT_PATH" <<EOF
[Unit]
Description=CyberSMA Pulse Local Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=\${BIN_PATH} --config \${CONFIG_PATH}
Restart=always
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now "$SERVICE_NAME"
  echo ""
  echo "CyberSMA Pulse Local Agent installed and started via systemd."
  echo "  Server : \${CLEAN_URL}"
  echo "  Config : \${CONFIG_PATH}"
  echo "  Status : systemctl status \${SERVICE_NAME}"
else
  echo "Installed binary to \${BIN_PATH} and config to \${CONFIG_PATH} (systemctl not found)."
fi
`;
}

async function serveAgentDownload(
  request: Request,
  path: string,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "Method not allowed" }, 405);
  }
  const rest = path.slice("/agent/download/".length);
  const parts = rest.split("/").filter(Boolean);
  let r2Key = "";
  let fileName = "";
  if (parts.length === 1) {
    fileName = decodeURIComponent(parts[0]!);
    r2Key = `latest/${fileName}`;
  } else if (parts.length === 2) {
    const ver = decodeURIComponent(parts[0]!);
    if (!AGENT_VERSION_RE.test(ver)) {
      return json({ error: "Invalid agent version" }, 400);
    }
    fileName = decodeURIComponent(parts[1]!);
    r2Key = `${ver}/${fileName}`;
  } else {
    return json({ error: "Agent artifact not found" }, 404);
  }

  const contentType = AGENT_ARTIFACTS.get(fileName);
  if (!contentType) {
    return json({ error: "Agent artifact not found" }, 404);
  }
  if (!env.AGENT_RELEASES) {
    return json({ error: "Agent release storage is not configured" }, 503);
  }

  const obj =
    request.method === "HEAD"
      ? await env.AGENT_RELEASES.head(r2Key)
      : await env.AGENT_RELEASES.get(r2Key);
  if (!obj) {
    return json({ error: "Agent artifact not found" }, 404);
  }

  const headers = new Headers();
  headers.set("content-type", contentType);
  headers.set("cache-control", "public, max-age=300");
  if (typeof obj.size === "number") headers.set("content-length", String(obj.size));
  if (obj.httpEtag) headers.set("etag", obj.httpEtag);
  if (!fileName.endsWith(".txt")) {
    headers.set("content-disposition", `attachment; filename="${fileName}"`);
  }

  return new Response(
    request.method === "HEAD" ? null : (obj as R2ObjectBody).body,
    { status: 200, headers },
  );
}

/**
 * Handle `/agent/*`, `/api/agent/*`, and `/api/agents*`. Returns null if unmatched.
 */
export async function handleAgentRoutes(
  request: Request,
  path: string,
  env: Env,
): Promise<Response | null> {
  const url = new URL(request.url);

  // -------------------------------------------------------------------------
  // Public installer scripts & R2 binary/MSI downloads
  // -------------------------------------------------------------------------
  if (path === "/agent/install.ps1") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return textScript(renderPowerShellInstaller(url.origin));
  }
  if (path === "/agent/install.sh") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return textScript(renderLinuxInstaller(url.origin));
  }
  if (path.startsWith("/agent/download/")) {
    return serveAgentDownload(request, path, env);
  }

  // -------------------------------------------------------------------------
  // Agent runtime endpoints (Bearer token auth)
  // -------------------------------------------------------------------------
  if (path === "/api/agent/jobs") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const token = extractBearerToken(request);
    const agent = token ? await authenticateAgentToken(env.DB, token) : null;
    if (!agent) return json({ error: "Invalid or disabled agent token" }, 401);

    await touchAgentHeartbeat(env.DB, agent.workspaceId, agent.agentId, {
      hostname: request.headers.get("x-agent-hostname")?.trim().slice(0, 128) || undefined,
      os: request.headers.get("x-agent-os")?.trim().slice(0, 64) || undefined,
      version: request.headers.get("x-agent-version")?.trim().slice(0, 32) || undefined,
      ip: request.headers.get("cf-connecting-ip")?.trim().slice(0, 64) || undefined,
    });

    const runtime = await loadWorkspaceRuntime(env.DB, agent.workspaceId, configEncryptionKey(env));
    const monitors = await buildAgentJobSites(runtime, agent.agentId, env);
    const body: AgentJobsResponse = {
      agentId: agent.agentId,
      workspaceId: agent.workspaceId,
      pollIntervalSec: AGENT_POLL_INTERVAL_SEC,
      serverTime: iso(Date.now()),
      monitors,
    };
    return json(body);
  }

  if (path === "/api/agent/report") {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const token = extractBearerToken(request);
    const agent = token ? await authenticateAgentToken(env.DB, token) : null;
    if (!agent) return json({ error: "Invalid or disabled agent token" }, 401);

    const rawBody = await readJsonBody(request);
    const validated = validateAgentReport(rawBody);
    if (!validated.ok) return json({ error: validated.error }, 400);

    await touchAgentHeartbeat(env.DB, agent.workspaceId, agent.agentId, {
      hostname: validated.value.hostname ?? request.headers.get("x-agent-hostname")?.trim().slice(0, 128),
      os: validated.value.os ?? request.headers.get("x-agent-os")?.trim().slice(0, 64),
      version: validated.value.version ?? request.headers.get("x-agent-version")?.trim().slice(0, 32),
      ip: request.headers.get("cf-connecting-ip")?.trim().slice(0, 64) || undefined,
    });

    const result = await ingestAgentReport(env, agent.workspaceId, agent.agentId, validated.value);
    return json({
      ok: true,
      accepted: result.accepted,
      pollIntervalSec: result.pollIntervalSec,
      serverTime: iso(Date.now()),
      monitors: result.monitors,
    });
  }

  // -------------------------------------------------------------------------
  // Admin CRUD endpoints (Workspace SSO Admin session)
  // -------------------------------------------------------------------------
  if (path === "/api/agents") {
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;
    const workspaceId = sessionWorkspaceId(session!);

    if (request.method === "GET") {
      const monitors = await listWorkspaceMonitors(env.DB, workspaceId);
      const agents = await listWorkspaceAgents(env.DB, workspaceId, monitors);
      const unlimited = await isWorkspaceUnlimitedSaasLimits(env, workspaceId);
      const body: AgentListResponse = {
        workspaceId,
        quota: {
          used: agents.length,
          limit: unlimited ? null : workspaceAgentLimit(env),
        },
        agents,
      };
      return json(body);
    }

    if (request.method === "POST") {
      const rawBody = await readJsonBody(request);
      const nameRes = validateAgentName(
        rawBody && typeof rawBody === "object" ? (rawBody as { name?: unknown }).name : undefined,
      );
      if (!nameRes.ok) return json({ error: nameRes.error }, 400);

      const existing = await listWorkspaceAgents(env.DB, workspaceId, []);
      const unlimited = await isWorkspaceUnlimitedSaasLimits(env, workspaceId);
      const limit = unlimited ? null : workspaceAgentLimit(env);
      if (limit !== null && existing.length >= limit) {
        return json(
          { error: `Local Agent limit reached (${existing.length}/${limit}). Delete an unused agent first.` },
          403,
        );
      }

      const created = await createWorkspaceAgent(env.DB, workspaceId, nameRes.value);
      const response: AgentCreateResponse = {
        agent: created.agent,
        token: created.token,
        install: buildInstallCommands(url.origin, created.token),
      };
      return json(response, 201);
    }

    return json({ error: "Method not allowed" }, 405);
  }

  const rotateMatch = /^\/api\/agents\/([^/]+)\/rotate$/.exec(path);
  if (rotateMatch) {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;

    const workspaceId = sessionWorkspaceId(session!);
    const agentId = decodeURIComponent(rotateMatch[1]!);
    const rotated = await rotateWorkspaceAgentToken(env.DB, workspaceId, agentId);
    if (!rotated) return json({ error: "Agent not found" }, 404);

    const response: AgentCreateResponse = {
      agent: rotated.agent,
      token: rotated.token,
      install: buildInstallCommands(url.origin, rotated.token),
    };
    return json(response);
  }

  const agentMatch = /^\/api\/agents\/([^/]+)$/.exec(path);
  if (agentMatch) {
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;

    const workspaceId = sessionWorkspaceId(session!);
    const agentId = decodeURIComponent(agentMatch[1]!);

    if (request.method === "PATCH") {
      const rawBody = await readJsonBody(request);
      if (!rawBody || typeof rawBody !== "object") {
        return json({ error: "Invalid JSON request body" }, 400);
      }
      const obj = rawBody as { name?: unknown; enabled?: unknown };
      const patch: { name?: string; enabled?: boolean } = {};
      if (obj.name !== undefined) {
        const nameRes = validateAgentName(obj.name);
        if (!nameRes.ok) return json({ error: nameRes.error }, 400);
        patch.name = nameRes.value;
      }
      if (obj.enabled !== undefined) {
        patch.enabled = Boolean(obj.enabled);
      }
      const updated = await updateWorkspaceAgent(env.DB, workspaceId, agentId, patch);
      if (!updated) return json({ error: "Agent not found" }, 404);
      return json({ agent: updated });
    }

    if (request.method === "DELETE") {
      const deleted = await deleteWorkspaceAgent(env.DB, workspaceId, agentId);
      if (!deleted) return json({ error: "Agent not found" }, 404);
      return json({ ok: true });
    }

    return json({ error: "Method not allowed" }, 405);
  }

  return null;
}
