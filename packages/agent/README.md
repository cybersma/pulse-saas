# CyberSMA Pulse Local Agent

Lightweight, outbound-only LAN probe agent for **CyberSMA Pulse**. Runs as a native **Windows Service** (`CyberSMAPulseAgent`) on Windows Server or a **systemd service** (`cybersma-pulse-agent`) on Linux — no Docker, Node.js, Python, or inbound firewall ports required.

## Capabilities
- **HTTP / HTTPS** probes (`expectedStatus`, `method`, `headers`, `keyword`, `keywordAbsent`, `expectJson`, `verifyTls`, optional `ssl` cert expiry).
- **TCP** port checks (databases, SSH, RDP, internal APIs).
- **SSL/TLS** certificate expiry checks on internal hosts.
- **ICMP Ping** for routers, switches, cameras, NAS devices, and hosts without open TCP ports.
- **Single outbound HTTPS 443 poll** every 5 minutes (combines reporting results + syncing assigned monitors).

## Quick Install

Generate an Agent Token in **Pulse → Settings → Local Agents**.

### Windows Server (PowerShell as Administrator)
```powershell
& ([scriptblock]::Create((irm "https://pulse-<workspace>.cybersma.org/agent/install.ps1"))) -Token "pla_..."
```
Uninstall:
```powershell
& ([scriptblock]::Create((irm "https://pulse-<workspace>.cybersma.org/agent/install.ps1"))) -Uninstall
```

### Windows Server (Silent MSI for GPO / RMM)
Download `pulse-agent-windows-amd64.msi` from the latest GitHub Release and run:
```powershell
msiexec /i pulse-agent-windows-amd64.msi PULSE_URL="https://pulse-<workspace>.cybersma.org" PULSE_TOKEN="pla_..." /qn
```

### Linux (`amd64` / `arm64`, systemd)
```bash
curl -fsSL "https://pulse-<workspace>.cybersma.org/agent/install.sh" | sudo bash -s -- --token "pla_..."
```
Uninstall:
```bash
curl -fsSL "https://pulse-<workspace>.cybersma.org/agent/install.sh" | sudo bash -s -- --uninstall
```

## Build & Test
```bash
cd packages/agent
go test -v ./...
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=0.3.0" -o pulse-agent-windows-amd64.exe .
GOOS=linux   GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=0.3.0" -o pulse-agent-linux-amd64 .
GOOS=linux   GOARCH=arm64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=0.3.0" -o pulse-agent-linux-arm64 .
```
