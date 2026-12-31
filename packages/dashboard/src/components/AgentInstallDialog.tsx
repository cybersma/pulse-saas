import { useState } from "react";
import type { AgentCreateResponse } from "@blip/shared";
import { Check, Copy, Download, Terminal, AlertTriangle, Container } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

interface AgentInstallDialogProps {
  open: boolean;
  onClose: () => void;
  payload: AgentCreateResponse | null;
}

function CopyBlock({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored if clipboard blocked.
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => void handleCopy()}>
          {copied ? <Check className="size-3.5 text-up" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre className="overflow-x-auto rounded-lg border border-border bg-muted/50 p-3 font-mono text-xs leading-relaxed text-foreground">
        <code>{value}</code>
      </pre>
    </div>
  );
}

export function AgentInstallDialog({ open, onClose, payload }: AgentInstallDialogProps) {
  if (!payload) return null;
  const { agent, token, install } = payload;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Install Local Agent: ${agent.name}`}
      description="Run one of the commands below inside your private network. The agent connects outbound over HTTPS (443) only."
      footer={
        <Button type="button" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-degraded/40 bg-degraded-soft px-3.5 py-2.5 text-xs text-degraded">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <p>
            Save this token now — for security it is stored as a SHA-256 hash and will{" "}
            <span className="font-semibold">not be shown again</span>. You can rotate it anytime to
            generate a new one.
          </p>
        </div>

        <CopyBlock label="Agent Token" value={token} />

        <Tabs defaultValue="windows-ps" className="space-y-3">
          <TabsList className="flex flex-wrap">
            <TabsTrigger value="windows-ps" className="gap-1.5 text-xs">
              <Terminal className="size-3.5" />
              Windows PowerShell
            </TabsTrigger>
            <TabsTrigger value="windows-msi" className="gap-1.5 text-xs">
              <Download className="size-3.5" />
              Windows (.msi)
            </TabsTrigger>
            <TabsTrigger value="linux" className="gap-1.5 text-xs">
              <Terminal className="size-3.5" />
              Linux (systemd)
            </TabsTrigger>
            {install.dockerCommand && (
              <TabsTrigger value="docker" className="gap-1.5 text-xs">
                <Container className="size-3.5" />
                Docker
              </TabsTrigger>
            )}
          </TabsList>

          <TabsContent value="windows-ps" className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Open <span className="font-medium text-foreground">PowerShell as Administrator</span> on
              Windows Server and run:
            </p>
            <CopyBlock label="Install & start Windows Service" value={install.windowsPowerShell} />
            <CopyBlock label="Uninstall later" value={install.uninstallWindows} />
          </TabsContent>

          <TabsContent value="windows-msi" className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Ideal for GPO, Intune, or RMM silent deployments on Windows Server (64-bit).
            </p>
            <a
              href={install.windowsMsiUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs font-medium text-foreground hover:bg-accent"
            >
              <Download className="size-4 text-primary" />
              Download pulse-agent-windows-amd64.msi
            </a>
            <CopyBlock label="Silent install command (Administrator)" value={install.windowsMsiCommand} />
          </TabsContent>

          <TabsContent value="linux" className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Supports Linux <span className="font-medium text-foreground">amd64</span> and{" "}
              <span className="font-medium text-foreground">arm64</span> with systemd:
            </p>
            <CopyBlock label="Install & start systemd service" value={install.linuxShell} />
            <CopyBlock label="Uninstall later" value={install.uninstallLinux} />
          </TabsContent>

          {install.dockerCommand && (
            <TabsContent value="docker" className="space-y-3">
              <p className="text-xs text-muted-foreground">
                Lightweight container (~15 MB) with built-in SNMP polling and optional LAN heartbeat
                relay (<code className="font-mono">-e PULSE_AGENT_RELAY_ADDR=:9191 -p 9191:9191</code>).
              </p>
              <CopyBlock label="Run with Docker" value={install.dockerCommand} />
            </TabsContent>
          )}
        </Tabs>
      </div>
    </Dialog>
  );
}
