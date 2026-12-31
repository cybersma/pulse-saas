# CyberSMA Pulse Local Agent

Lightweight, outbound-only LAN probe agent for **CyberSMA Pulse**. Runs as a native **Windows Service** (`CyberSMAPulseAgent`) on Windows Server or a **systemd service** (`cybersma-pulse-agent`) on Linux — no Docker, Node.js, Python, or inbound firewall ports required.

## Capabilities
- **HTTP / HTTPS** probes (`expectedStatus`, `method`, `headers`, `keyword`, `keywordAbsent`, `expectJson`, `verifyTls`, optional `ssl` cert expiry).
- **TCP** port checks (databases, SSH, RDP, internal APIs).
- **SSL/TLS** certificate expiry checks on internal hosts.
- **ICMP Ping** for routers, switches, cameras, NAS devices, and hosts without open TCP ports.
- **SNMPv1 / SNMPv2c** (pure Go, zero external dependencies) with 5 device presets: `network_device`, `ups`, `nas_server`, `printer`, and `custom_oid`.
- **Optional LAN Heartbeat Relay** (`PULSE_AGENT_RELAY_ADDR=:9191`) so air-gapped servers/NAS devices without direct Internet access can send backup heartbeats over LAN.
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

### Docker (Lightweight ~15 MB container)
```bash
docker run -d --name cybersma-pulse-agent --restart unless-stopped \
  -e PULSE_URL="https://pulse-<workspace>.cybersma.org" \
  -e PULSE_TOKEN="pla_..." \
  ghcr.io/cybersma/pulse-agent:latest
```
Add `-e PULSE_AGENT_RELAY_ADDR=:9191 -p 9191:9191` to enable the optional local LAN heartbeat relay for air-gapped backup jobs (`http://<agent-lan-ip>:9191/ping/<token>`).

## Build & Test
```bash
cd packages/agent
go test -v ./...
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=0.3.0" -o pulse-agent-windows-amd64.exe .
GOOS=linux   GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=0.3.0" -o pulse-agent-linux-amd64 .
GOOS=linux   GOARCH=arm64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=0.3.0" -o pulse-agent-linux-arm64 .
```
