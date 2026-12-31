import { useEffect, useState, type FormEvent } from "react";
import {
  ChevronDown,
  ChevronRight,
  Globe,
  Code2,
  Server,
  Radio,
  HeartPulse,
  Play,
  Plus,
  Trash2,
  Copy,
  Check,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  XCircle,
} from "lucide-react";
import type {
  CheckType,
  GroupConfig,
  JsonAssertion,
  MonitorRecord,
  MonitorTestResult,
  ProbeRunner,
  SiteConfig,
  SnmpOidRule,
  SnmpOperator,
  SnmpPreset,
  SnmpVersion,
} from "@blip/shared";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { createMonitor, testMonitorConfig, updateMonitor, useAgents } from "@/lib/api";
import { useToast } from "@/components/ToastProvider";
import { cn } from "@/lib/utils";

interface HeaderRow {
  key: string;
  value: string;
}

interface JsonAssertionRow {
  path: string;
  mode: "equals" | "contains";
  value: string;
}

interface MonitorFormDialogProps {
  open: boolean;
  onClose: () => void;
  /** When provided, edits the existing monitor instead of creating a new one. */
  initial?: MonitorRecord | null;
  /** Optional prefill when switching from the quick onboarding form. */
  prefill?: { name?: string; url?: string };
  groups?: GroupConfig[];
  onSaved?: (monitor: MonitorRecord) => void;
}

interface SnmpOidRow {
  oid: string;
  label: string;
  operator: SnmpOperator;
  warnValue: string;
  critValue: string;
}

const SNMP_PRESETS: Array<{ value: SnmpPreset; label: string }> = [
  { value: "network_device", label: "Switch / Router / Firewall" },
  { value: "ups", label: "UPS (Battery / Power)" },
  { value: "nas_server", label: "NAS / Server (CPU/RAM/Disk)" },
  { value: "printer", label: "Network Printer (Toner)" },
  { value: "custom_oid", label: "Custom OID Rules" },
];

const HEARTBEAT_INTERVAL_PRESETS = [
  { label: "1h", sec: 3600 },
  { label: "6h", sec: 21600 },
  { label: "24h", sec: 86400 },
  { label: "7d", sec: 604800 },
];

const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

function parseExpectedStatus(raw: string): number | number[] | undefined {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 100 && n <= 599);
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : parts;
}

function parseJsonEqualsValue(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (trimmed !== "" && !Number.isNaN(Number(trimmed)) && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return raw;
}

export function MonitorFormDialog({
  open,
  onClose,
  initial,
  prefill,
  groups = [],
  onSaved,
}: MonitorFormDialogProps) {
  const { toast } = useToast();
  const isEdit = Boolean(initial);
  const { data: agentsRes } = useAgents(open);
  const agents = agentsRes?.agents ?? [];

  // Core fields
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [type, setType] = useState<CheckType>("http");
  const [runner, setRunner] = useState<ProbeRunner>("cloud");
  const [agentId, setAgentId] = useState<string>("");
  const [group, setGroup] = useState<string>("");
  const [isPublic, setIsPublic] = useState(true);
  const [paused, setPaused] = useState(false);
  const [sslEnabled, setSslEnabled] = useState(true);
  const [domainEnabled, setDomainEnabled] = useState(false);

  // Advanced fields
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [port, setPort] = useState("");
  const [method, setMethod] = useState<NonNullable<SiteConfig["method"]>>("GET");
  const [expectedStatus, setExpectedStatus] = useState("");
  const [keyword, setKeyword] = useState("");
  const [keywordAbsent, setKeywordAbsent] = useState("");
  const [followRedirects, setFollowRedirects] = useState(true);
  const [body, setBody] = useState("");
  const [headers, setHeaders] = useState<HeaderRow[]>([]);
  const [assertions, setAssertions] = useState<JsonAssertionRow[]>([]);
  const [timeoutMs, setTimeoutMs] = useState("");
  const [retries, setRetries] = useState("");
  const [degradedThresholdMs, setDegradedThresholdMs] = useState("");
  const [sslWarnDays, setSslWarnDays] = useState("");
  const [domainWarnDays, setDomainWarnDays] = useState("");

  // SNMP fields
  const [snmpVersion, setSnmpVersion] = useState<SnmpVersion>("2c");
  const [snmpPort, setSnmpPort] = useState("161");
  const [snmpPreset, setSnmpPreset] = useState<SnmpPreset>("network_device");
  const [snmpCommunity, setSnmpCommunity] = useState("");
  const [snmpCommunityHint, setSnmpCommunityHint] = useState<string | undefined>();
  const [snmpCpuWarn, setSnmpCpuWarn] = useState("85");
  const [snmpMemWarn, setSnmpMemWarn] = useState("85");
  const [snmpDiskWarn, setSnmpDiskWarn] = useState("85");
  const [snmpDiskCrit, setSnmpDiskCrit] = useState("95");
  const [snmpBatWarn, setSnmpBatWarn] = useState("30");
  const [snmpOids, setSnmpOids] = useState<SnmpOidRow[]>([]);

  // Heartbeat fields
  const [hbIntervalSec, setHbIntervalSec] = useState("86400");
  const [hbGraceSec, setHbGraceSec] = useState("1800");
  const [hbMinMb, setHbMinMb] = useState("");
  const [hbPingToken, setHbPingToken] = useState<string | undefined>();
  const [copiedPingUrl, setCopiedPingUrl] = useState(false);

  // Form state
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MonitorTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setTestResult(null);
    if (initial) {
      const c = initial.config;
      setName(c.name ?? "");
      setUrl(c.url ?? "");
      setType(c.type ?? "http");
      setRunner(c.runner === "agent" ? "agent" : "cloud");
      setAgentId(c.agentId ?? "");
      setGroup(c.group ?? "");
      setIsPublic(c.public ?? true);
      setPaused(c.paused ?? false);
      setSslEnabled(Boolean(c.ssl));
      setDomainEnabled(Boolean(c.domain));
      setDescription(c.description ?? "");
      setTagsText((c.tags ?? []).join(", "));
      setPort(c.port ? String(c.port) : "");
      setMethod(c.method ?? "GET");
      setExpectedStatus(
        c.expectedStatus === undefined
          ? ""
          : Array.isArray(c.expectedStatus)
            ? c.expectedStatus.join(", ")
            : String(c.expectedStatus),
      );
      setKeyword(c.keyword ?? "");
      setKeywordAbsent(c.keywordAbsent ?? "");
      setFollowRedirects(c.followRedirects ?? true);
      setBody(c.body ?? "");
      setHeaders(
        c.headers
          ? Object.entries(c.headers).map(([key, value]) => ({ key, value }))
          : [],
      );
      setAssertions(
        (c.expectJson ?? []).map((a) =>
          a.contains !== undefined
            ? { path: a.path, mode: "contains" as const, value: a.contains }
            : { path: a.path, mode: "equals" as const, value: String(a.equals ?? "") },
        ),
      );
      setTimeoutMs(c.timeoutMs !== undefined ? String(c.timeoutMs) : "");
      setRetries(c.retries !== undefined ? String(c.retries) : "");
      setDegradedThresholdMs(
        c.degradedThresholdMs !== undefined ? String(c.degradedThresholdMs) : "",
      );
      setSslWarnDays(typeof c.ssl === "object" && c.ssl.warnDays ? String(c.ssl.warnDays) : "");
      setDomainWarnDays(
        typeof c.domain === "object" && c.domain.warnDays
          ? c.domain.warnDays.join(", ")
          : "",
      );
      setSnmpVersion(c.snmp?.version === "1" ? "1" : "2c");
      setSnmpPort(String(c.snmp?.port ?? 161));
      setSnmpPreset(c.snmp?.preset ?? "network_device");
      setSnmpCommunity("");
      setSnmpCommunityHint(c.snmp?.communityHint);
      setSnmpCpuWarn(String(c.snmp?.cpuWarnPct ?? 85));
      setSnmpMemWarn(String(c.snmp?.memWarnPct ?? 85));
      setSnmpDiskWarn(String(c.snmp?.diskWarnPct ?? 85));
      setSnmpDiskCrit(String(c.snmp?.diskCritPct ?? 95));
      setSnmpBatWarn(String(c.snmp?.batteryWarnPct ?? 30));
      setSnmpOids(
        (c.snmp?.oids ?? []).map((r) => ({
          oid: r.oid,
          label: r.label ?? "",
          operator: r.operator ?? "gte",
          warnValue: r.warnValue !== undefined ? String(r.warnValue) : "",
          critValue: r.critValue !== undefined ? String(r.critValue) : "",
        })),
      );
      setHbIntervalSec(String(c.heartbeat?.expectedIntervalSec ?? 86400));
      setHbGraceSec(String(c.heartbeat?.gracePeriodSec ?? 1800));
      setHbMinMb(
        c.heartbeat?.minBytes && c.heartbeat.minBytes > 0
          ? String(Math.round((c.heartbeat.minBytes / (1024 * 1024)) * 100) / 100)
          : "",
      );
      setHbPingToken(c.heartbeat?.pingToken);
      setCopiedPingUrl(false);
      // Open advanced section automatically if monitor uses advanced features.
      setAdvancedOpen(
        Boolean(
          (c.type && c.type !== "http" && c.type !== "snmp" && c.type !== "heartbeat") ||
            c.method ||
            c.expectedStatus !== undefined ||
            c.keyword ||
            c.keywordAbsent ||
            c.headers ||
            c.body ||
            c.expectJson?.length ||
            c.timeoutMs !== undefined ||
            c.retries !== undefined ||
            c.degradedThresholdMs !== undefined,
        ),
      );
    } else {
      setName(prefill?.name ?? "");
      setUrl(prefill?.url ?? "");
      setType("http");
      setRunner("cloud");
      setAgentId("");
      setGroup("");
      setIsPublic(true);
      setPaused(false);
      setSslEnabled(true);
      setDomainEnabled(false);
      setDescription("");
      setTagsText("");
      setPort("");
      setMethod("GET");
      setExpectedStatus("");
      setKeyword("");
      setKeywordAbsent("");
      setFollowRedirects(true);
      setBody("");
      setHeaders([]);
      setAssertions([]);
      setTimeoutMs("");
      setRetries("");
      setDegradedThresholdMs("");
      setSslWarnDays("");
      setDomainWarnDays("");
      setSnmpVersion("2c");
      setSnmpPort("161");
      setSnmpPreset("network_device");
      setSnmpCommunity("");
      setSnmpCommunityHint(undefined);
      setSnmpCpuWarn("85");
      setSnmpMemWarn("85");
      setSnmpDiskWarn("85");
      setSnmpDiskCrit("95");
      setSnmpBatWarn("30");
      setSnmpOids([]);
      setHbIntervalSec("86400");
      setHbGraceSec("1800");
      setHbMinMb("");
      setHbPingToken(undefined);
      setCopiedPingUrl(false);
      setAdvancedOpen(false);
    }
  }, [open, initial, prefill]);

  function applyPreset(preset: "website" | "api" | "tcp" | "snmp" | "heartbeat") {
    setError(null);
    setTestResult(null);
    if (preset === "website") {
      setType("http");
      setRunner("cloud");
      setMethod("GET");
      setExpectedStatus("");
      setSslEnabled(true);
      setDomainEnabled(false);
      setAdvancedOpen(false);
    } else if (preset === "api") {
      setType("http");
      setRunner("cloud");
      setMethod("GET");
      setExpectedStatus("200");
      setSslEnabled(true);
      setDegradedThresholdMs("1000");
      setAdvancedOpen(true);
    } else if (preset === "tcp") {
      setType("tcp");
      setPort("5432");
      setSslEnabled(false);
      setDomainEnabled(false);
      setAdvancedOpen(true);
    } else if (preset === "snmp") {
      setType("snmp");
      setRunner("agent");
      setSnmpPort("161");
      setSnmpVersion("2c");
      setSnmpPreset("network_device");
      setSslEnabled(false);
      setDomainEnabled(false);
      setAdvancedOpen(false);
    } else {
      setType("heartbeat");
      setRunner("cloud");
      setSslEnabled(false);
      setDomainEnabled(false);
      setAdvancedOpen(false);
    }
  }

  function buildConfig(): SiteConfig {
    const effectiveRunner: ProbeRunner =
      type === "heartbeat" ? "cloud" : type === "snmp" ? "agent" : runner;
    const config: SiteConfig = {
      name: name.trim(),
      url: type === "heartbeat" ? (url.trim() || `heartbeat://${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")}`) : url.trim(),
      type,
      public: isPublic,
      paused,
      ...(effectiveRunner === "agent" ? { runner: "agent" } : {}),
      ...(effectiveRunner === "agent" && agentId ? { agentId } : {}),
    };

    if (group) config.group = group;
    if (description.trim()) config.description = description.trim();

    const tags = tagsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (tags.length > 0) config.tags = tags;

    if (type === "tcp") {
      const p = Number(port);
      if (Number.isInteger(p) && p > 0) config.port = p;
    }

    if (type === "http") {
      if (method !== "GET") config.method = method;
      const status = parseExpectedStatus(expectedStatus);
      if (status !== undefined) config.expectedStatus = status;
      if (keyword.trim()) config.keyword = keyword.trim();
      if (keywordAbsent.trim()) config.keywordAbsent = keywordAbsent.trim();
      if (!followRedirects) config.followRedirects = false;
      if (body && method !== "GET" && method !== "HEAD") config.body = body;

      const headerMap: Record<string, string> = {};
      for (const h of headers) {
        if (h.key.trim()) headerMap[h.key.trim()] = h.value;
      }
      if (Object.keys(headerMap).length > 0) config.headers = headerMap;

      const expectJson: JsonAssertion[] = [];
      for (const a of assertions) {
        const path = a.path.trim();
        if (!path) continue;
        if (a.mode === "contains") {
          expectJson.push({ path, contains: a.value });
        } else {
          expectJson.push({ path, equals: parseJsonEqualsValue(a.value) });
        }
      }
      if (expectJson.length > 0) config.expectJson = expectJson;
    }

    if (timeoutMs.trim()) config.timeoutMs = Number(timeoutMs);
    if (retries.trim()) config.retries = Number(retries);
    if (degradedThresholdMs.trim()) config.degradedThresholdMs = Number(degradedThresholdMs);

    if (sslEnabled || type === "ssl") {
      const warn = Number(sslWarnDays);
      config.ssl = Number.isInteger(warn) && warn > 0 ? { warnDays: warn } : true;
    } else {
      config.ssl = false;
    }

    if (domainEnabled || type === "domain") {
      const days = domainWarnDays
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      config.domain = days.length > 0 ? { warnDays: days } : true;
    } else {
      config.domain = false;
    }

    if (type === "snmp") {
      const oids: SnmpOidRule[] = snmpOids
        .filter((r) => r.oid.trim())
        .map((r) => {
          const rule: SnmpOidRule = { oid: r.oid.trim(), operator: r.operator };
          if (r.label.trim()) rule.label = r.label.trim();
          if (r.warnValue.trim()) {
            rule.warnValue = Number.isNaN(Number(r.warnValue)) ? r.warnValue.trim() : Number(r.warnValue);
          }
          if (r.critValue.trim()) {
            rule.critValue = Number.isNaN(Number(r.critValue)) ? r.critValue.trim() : Number(r.critValue);
          }
          return rule;
        });
      config.snmp = {
        version: snmpVersion,
        port: Number(snmpPort) || 161,
        preset: snmpPreset,
        ...(snmpCommunity.trim() ? { community: snmpCommunity.trim() } : {}),
        ...(Number(snmpCpuWarn) > 0 ? { cpuWarnPct: Number(snmpCpuWarn) } : {}),
        ...(Number(snmpMemWarn) > 0 ? { memWarnPct: Number(snmpMemWarn) } : {}),
        ...(Number(snmpDiskWarn) > 0 ? { diskWarnPct: Number(snmpDiskWarn) } : {}),
        ...(Number(snmpDiskCrit) > 0 ? { diskCritPct: Number(snmpDiskCrit) } : {}),
        ...(Number(snmpBatWarn) > 0 ? { batteryWarnPct: Number(snmpBatWarn) } : {}),
        ...(oids.length > 0 ? { oids } : {}),
      };
      config.ssl = false;
      config.domain = false;
    }

    if (type === "heartbeat") {
      const minMbNum = Number(hbMinMb);
      config.heartbeat = {
        expectedIntervalSec: Math.max(60, Math.round(Number(hbIntervalSec) || 86400)),
        gracePeriodSec: Math.max(0, Math.round(Number(hbGraceSec) || 0)),
        ...(Number.isFinite(minMbNum) && minMbNum > 0
          ? { minBytes: Math.round(minMbNum * 1024 * 1024) }
          : {}),
      };
      config.ssl = false;
      config.domain = false;
    }

    return config;
  }

  async function handleTest() {
    setError(null);
    setTestResult(null);
    if (!name.trim() || !url.trim()) {
      setError("Enter a monitor name and target URL before testing.");
      return;
    }
    setTesting(true);
    try {
      const res = await testMonitorConfig(buildConfig());
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Test check failed");
    } finally {
      setTesting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const config = buildConfig();
      let saved: MonitorRecord;
      if (isEdit && initial) {
        saved = await updateMonitor(initial.id, config);
        toast({ tone: "success", title: `Updated "${saved.config.name}"` });
      } else {
        const res = await createMonitor(config);
        saved = res.monitor;
        const statusHint = res.checkResult
          ? `Initial check: ${res.checkResult.status.toUpperCase()}${
              res.checkResult.responseTime != null ? ` (${res.checkResult.responseTime} ms)` : ""
            }`
          : "Saved and queued for monitoring.";
        toast({
          tone: "success",
          title: `Added "${saved.config.name}"`,
          description: statusHint,
        });
      }
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save monitor");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={saving ? () => {} : onClose}
      title={isEdit ? `Edit monitor — ${initial?.config.name}` : "Add monitor"}
      description={
        isEdit
          ? "Changes take effect immediately and update the live dashboard."
          : "Only a name and URL are required. Expand Advanced settings for custom assertions and thresholds."
      }
      className="max-w-2xl"
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleTest()}
            disabled={saving || testing || runner === "agent" || type === "heartbeat" || type === "snmp"}
            className="mr-auto"
            title={
              type === "heartbeat"
                ? "Backup Heartbeat monitors are passive — save to get your ping URL"
                : runner === "agent" || type === "snmp"
                  ? "Local Agent monitors are probed from your private network after saving"
                  : undefined
            }
          >
            {testing ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
            Test check
          </Button>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="monitor-config-form" disabled={saving}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {isEdit ? "Save changes" : "Create monitor"}
          </Button>
        </>
      }
    >
      <form id="monitor-config-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {/* Quick presets (create mode only) */}
        {!isEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Presets:</span>
            <Button
              type="button"
              size="sm"
              variant={type === "http" && !expectedStatus ? "secondary" : "outline"}
              onClick={() => applyPreset("website")}
            >
              <Globe className="size-3.5" />
              HTTPS Website
            </Button>
            <Button
              type="button"
              size="sm"
              variant={type === "http" && expectedStatus === "200" ? "secondary" : "outline"}
              onClick={() => applyPreset("api")}
            >
              <Code2 className="size-3.5" />
              JSON API
            </Button>
            <Button
              type="button"
              size="sm"
              variant={type === "tcp" ? "secondary" : "outline"}
              onClick={() => applyPreset("tcp")}
            >
              <Server className="size-3.5" />
              TCP Port
            </Button>
            <Button
              type="button"
              size="sm"
              variant={type === "snmp" ? "secondary" : "outline"}
              onClick={() => applyPreset("snmp")}
            >
              <Radio className="size-3.5" />
              SNMP (LAN)
            </Button>
            <Button
              type="button"
              size="sm"
              variant={type === "heartbeat" ? "secondary" : "outline"}
              onClick={() => applyPreset("heartbeat")}
            >
              <HeartPulse className="size-3.5" />
              Backup Heartbeat
            </Button>
          </div>
        )}

        {/* Simple mode fields */}
        <div className={cn("grid gap-4", type === "heartbeat" ? "sm:grid-cols-1" : "sm:grid-cols-2")}>
          <div className="space-y-1.5">
            <label htmlFor="m-name" className="text-xs font-medium text-foreground">
              Monitor name <span className="text-down">*</span>
            </label>
            <Input
              id="m-name"
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={
                type === "heartbeat"
                  ? "e.g. Synology Nightly Backup"
                  : type === "snmp"
                    ? "e.g. Core Switch Floor 1"
                    : "e.g. Main Website"
              }
            />
          </div>

          {type !== "heartbeat" && (
            <div className="space-y-1.5">
              <label htmlFor="m-url" className="text-xs font-medium text-foreground">
                {type === "tcp"
                  ? "Host or host:port"
                  : type === "ping" || type === "snmp"
                    ? "IP address or hostname"
                    : "Target URL"}{" "}
                <span className="text-down">*</span>
              </label>
              <Input
                id="m-url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={
                  type === "ping" || type === "snmp"
                    ? "192.168.1.1"
                    : type === "tcp"
                      ? runner === "agent"
                        ? "192.168.1.10:1433"
                        : "db.example.com:5432"
                      : runner === "agent"
                        ? "http://192.168.1.20:8080/health"
                        : "https://example.com"
                }
              />
            </div>
          )}
        </div>

        {/* Dedicated SNMP configuration panel */}
        {type === "snmp" && (
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <Radio className="size-3.5 text-primary" />
              SNMP Configuration (runs via Local Agent over UDP)
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium">Device preset</label>
                <Select value={snmpPreset} onValueChange={(v) => setSnmpPreset(v as SnmpPreset)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SNMP_PRESETS.map((p) => (
                      <SelectItem key={p.value} value={p.value}>
                        {p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Version</label>
                  <Select value={snmpVersion} onValueChange={(v) => setSnmpVersion(v as SnmpVersion)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="2c">SNMPv2c</SelectItem>
                      <SelectItem value="1">SNMPv1</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="snmp-port" className="text-xs font-medium">UDP Port</label>
                  <Input
                    id="snmp-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={snmpPort}
                    onChange={(e) => setSnmpPort(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="snmp-comm" className="text-xs font-medium">
                  Community string {snmpCommunityHint && <span className="text-muted-foreground">(saved: {snmpCommunityHint})</span>}
                </label>
                <Input
                  id="snmp-comm"
                  type="password"
                  value={snmpCommunity}
                  onChange={(e) => setSnmpCommunity(e.target.value)}
                  placeholder={snmpCommunityHint ? "Leave blank to keep existing" : "public"}
                />
              </div>
              {(snmpPreset === "network_device" || snmpPreset === "nas_server") && (
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1.5">
                    <label htmlFor="snmp-cpu" className="text-xs font-medium">CPU warn %</label>
                    <Input id="snmp-cpu" type="number" min={1} max={100} value={snmpCpuWarn} onChange={(e) => setSnmpCpuWarn(e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="snmp-mem" className="text-xs font-medium">RAM warn %</label>
                    <Input id="snmp-mem" type="number" min={1} max={100} value={snmpMemWarn} onChange={(e) => setSnmpMemWarn(e.target.value)} />
                  </div>
                </div>
              )}
              {snmpPreset === "ups" && (
                <div className="space-y-1.5">
                  <label htmlFor="snmp-bat" className="text-xs font-medium">Battery warn %</label>
                  <Input id="snmp-bat" type="number" min={1} max={100} value={snmpBatWarn} onChange={(e) => setSnmpBatWarn(e.target.value)} />
                </div>
              )}
            </div>

            {snmpPreset === "nas_server" && (
              <div className="grid grid-cols-2 gap-2 sm:max-w-xs">
                <div className="space-y-1.5">
                  <label htmlFor="snmp-dwarn" className="text-xs font-medium">Disk warn %</label>
                  <Input id="snmp-dwarn" type="number" min={1} max={100} value={snmpDiskWarn} onChange={(e) => setSnmpDiskWarn(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="snmp-dcrit" className="text-xs font-medium">Disk critical %</label>
                  <Input id="snmp-dcrit" type="number" min={1} max={100} value={snmpDiskCrit} onChange={(e) => setSnmpDiskCrit(e.target.value)} />
                </div>
              </div>
            )}

            {snmpPreset === "custom_oid" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium">Custom OID rules</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() =>
                      setSnmpOids((prev) => [
                        ...prev,
                        { oid: "", label: "", operator: "gte", warnValue: "", critValue: "" },
                      ])
                    }
                  >
                    <Plus className="size-3.5" /> Add OID
                  </Button>
                </div>
                {snmpOids.map((row, idx) => (
                  <div key={idx} className="grid grid-cols-[1.4fr_0.9fr_0.75fr_0.6fr_0.6fr_auto] items-center gap-1.5">
                    <Input
                      value={row.oid}
                      onChange={(e) => setSnmpOids((prev) => prev.map((r, i) => (i === idx ? { ...r, oid: e.target.value } : r)))}
                      placeholder="1.3.6.1.4.1..."
                      className="h-8 font-mono text-[11px]"
                    />
                    <Input
                      value={row.label}
                      onChange={(e) => setSnmpOids((prev) => prev.map((r, i) => (i === idx ? { ...r, label: e.target.value } : r)))}
                      placeholder="Label"
                      className="h-8 text-xs"
                    />
                    <Select
                      value={row.operator}
                      onValueChange={(v) => setSnmpOids((prev) => prev.map((r, i) => (i === idx ? { ...r, operator: v as SnmpOperator } : r)))}
                    >
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="gt">&gt;</SelectItem>
                        <SelectItem value="gte">&gt;=</SelectItem>
                        <SelectItem value="lt">&lt;</SelectItem>
                        <SelectItem value="lte">&lt;=</SelectItem>
                        <SelectItem value="eq">==</SelectItem>
                        <SelectItem value="neq">!=</SelectItem>
                        <SelectItem value="contains">contains</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      value={row.warnValue}
                      onChange={(e) => setSnmpOids((prev) => prev.map((r, i) => (i === idx ? { ...r, warnValue: e.target.value } : r)))}
                      placeholder="Warn"
                      className="h-8 text-xs"
                    />
                    <Input
                      value={row.critValue}
                      onChange={(e) => setSnmpOids((prev) => prev.map((r, i) => (i === idx ? { ...r, critValue: e.target.value } : r)))}
                      placeholder="Crit"
                      className="h-8 text-xs"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 text-muted-foreground hover:text-down"
                      onClick={() => setSnmpOids((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label="Remove OID"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Dedicated Backup Heartbeat configuration panel */}
        {type === "heartbeat" && (
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <HeartPulse className="size-3.5 text-primary" />
              Backup Heartbeat (Dead Man&apos;s Switch)
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground mr-1">Expected every:</span>
              {HEARTBEAT_INTERVAL_PRESETS.map((p) => (
                <Button
                  key={p.sec}
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  variant={Number(hbIntervalSec) === p.sec ? "secondary" : "outline"}
                  onClick={() => setHbIntervalSec(String(p.sec))}
                >
                  {p.label}
                </Button>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <label htmlFor="hb-interval" className="text-xs font-medium">Interval (sec)</label>
                <Input id="hb-interval" type="number" min={60} max={2592000} value={hbIntervalSec} onChange={(e) => setHbIntervalSec(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="hb-grace" className="text-xs font-medium">Grace period (sec)</label>
                <Input id="hb-grace" type="number" min={0} max={86400} value={hbGraceSec} onChange={(e) => setHbGraceSec(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="hb-minmb" className="text-xs font-medium">Min backup size (MB)</label>
                <Input id="hb-minmb" type="number" min={0} step="any" placeholder="Optional" value={hbMinMb} onChange={(e) => setHbMinMb(e.target.value)} />
              </div>
            </div>
            {hbPingToken && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">Ping URL</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1 px-2 text-xs"
                    onClick={() => {
                      const fullUrl = `${window.location.origin}/api/ping/${hbPingToken}`;
                      void navigator.clipboard.writeText(fullUrl).then(() => {
                        setCopiedPingUrl(true);
                        window.setTimeout(() => setCopiedPingUrl(false), 1800);
                      });
                    }}
                  >
                    {copiedPingUrl ? <Check className="size-3.5 text-up" /> : <Copy className="size-3.5" />}
                    {copiedPingUrl ? "Copied" : "Copy URL"}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-md border border-border bg-background px-2.5 py-2 font-mono text-[11px]">
                  <code>{`${window.location.origin}/api/ping/${hbPingToken}`}</code>
                </pre>
              </div>
            )}
          </div>
        )}

        {/* Probe location: Cloud Edge vs Local Agent (Private LAN) */}
        {type !== "heartbeat" && (
        <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">Probe location</label>
            <Select
              value={runner}
              onValueChange={(v) => {
                const next = v as ProbeRunner;
                setRunner(next);
                if (next === "cloud" && (type === "ping" || type === "snmp")) setType("http");
                if (next === "agent") setDomainEnabled(false);
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="cloud">Cloud (Cloudflare Edge)</SelectItem>
                <SelectItem value="agent">Local Agent (Private LAN)</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {runner === "agent" ? (
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Target agent</label>
              <Select
                value={agentId || "__any__"}
                onValueChange={(v) => setAgentId(v === "__any__" ? "" : v)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Any online agent" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__any__">Any online agent in workspace</SelectItem>
                  {agents.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.name} ({a.online ? "online" : "offline"})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {agents.length === 0 && (
                <p className="text-[11px] text-degraded">
                  No local agents configured yet — add one in Settings → Local Agents.
                </p>
              )}
            </div>
          ) : (
            <div className="flex items-center text-xs text-muted-foreground">
              Public endpoints probed globally from Cloudflare Edge every 5 minutes.
            </div>
          )}
        </div>
        )}

        {groups.length > 0 && (
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground">Group</label>
            <Select value={group || "__none__"} onValueChange={(v) => setGroup(v === "__none__" ? "" : v)}>
              <SelectTrigger>
                <SelectValue placeholder="No group" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">No group</SelectItem>
                {groups.map((g) => (
                  <SelectItem key={g.id} value={g.id}>
                    {g.icon ? `${g.icon} ${g.name}` : g.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Quick toggles */}
        {type !== "snmp" && type !== "heartbeat" && (
        <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-3">
          <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
            <span className="font-medium">SSL certificate</span>
            <Switch
              checked={type === "ssl" ? true : sslEnabled}
              disabled={type === "ssl" || type === "tcp"}
              onCheckedChange={setSslEnabled}
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
            <span className="font-medium">Domain expiry</span>
            <Switch
              checked={type === "domain" ? true : domainEnabled}
              disabled={type === "domain"}
              onCheckedChange={setDomainEnabled}
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
            <span className="font-medium">Public status page</span>
            <Switch checked={isPublic} onCheckedChange={setIsPublic} />
          </label>
        </div>
        )}

        {/* Test result banner */}
        {testResult && (
          <div
            className={cn(
              "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs",
              testResult.status === "up" && "border-up/40 bg-up-soft text-up",
              testResult.status === "degraded" && "border-degraded/40 bg-degraded-soft text-degraded",
              testResult.status === "down" && "border-down/40 bg-down-soft text-down",
            )}
          >
            {testResult.status === "up" ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
            ) : testResult.status === "degraded" ? (
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            ) : (
              <XCircle className="mt-0.5 size-4 shrink-0" />
            )}
            <div className="space-y-0.5">
              <p className="font-medium">
                Test result: {testResult.status.toUpperCase()}
                {testResult.httpStatus !== undefined ? ` · HTTP ${testResult.httpStatus}` : ""}
                {testResult.responseTime !== null ? ` · ${testResult.responseTime} ms` : ""}
              </p>
              {testResult.error && <p className="opacity-90">{testResult.error}</p>}
            </div>
          </div>
        )}

        {/* Validation / API error */}
        {error && (
          <div className="rounded-lg border border-down/40 bg-down-soft px-3.5 py-2.5 text-xs text-down">
            {error}
          </div>
        )}

        {/* Advanced settings collapsible */}
        <div className="rounded-lg border border-border">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-foreground hover:bg-accent/50"
          >
            <span>Advanced settings</span>
            {advancedOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
          </button>

          {advancedOpen && (
            <div className="space-y-4 border-t border-border px-3.5 py-3.5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">Check type</label>
                  <Select value={type} onValueChange={(v) => setType(v as CheckType)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="http">HTTP / HTTPS</SelectItem>
                      <SelectItem value="tcp">TCP Socket</SelectItem>
                      <SelectItem value="ssl">SSL Certificate Only</SelectItem>
                      {runner === "cloud" && (
                        <>
                          <SelectItem value="domain">Domain Expiry Only</SelectItem>
                          <SelectItem value="heartbeat">Backup Heartbeat (Passive)</SelectItem>
                        </>
                      )}
                      {runner === "agent" && (
                        <>
                          <SelectItem value="ping">ICMP Ping (LAN)</SelectItem>
                          <SelectItem value="snmp">SNMP Device (LAN)</SelectItem>
                        </>
                      )}
                    </SelectContent>
                  </Select>
                </div>

                {type === "tcp" ? (
                  <div className="space-y-1.5">
                    <label htmlFor="m-port" className="text-xs font-medium">
                      TCP port
                    </label>
                    <Input
                      id="m-port"
                      type="number"
                      min={1}
                      max={65535}
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      placeholder="5432"
                    />
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <label htmlFor="m-tags" className="text-xs font-medium">
                      Tags (comma-separated)
                    </label>
                    <Input
                      id="m-tags"
                      value={tagsText}
                      onChange={(e) => setTagsText(e.target.value)}
                      placeholder="production, api"
                    />
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="m-desc" className="text-xs font-medium">
                  Description
                </label>
                <Input
                  id="m-desc"
                  maxLength={300}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Optional description displayed on the status page"
                />
              </div>

              {type === "http" && (
                <>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium">HTTP method</label>
                      <Select
                        value={method}
                        onValueChange={(v) => setMethod(v as NonNullable<SiteConfig["method"]>)}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {HTTP_METHODS.map((m) => (
                            <SelectItem key={m} value={m}>
                              {m}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="m-status" className="text-xs font-medium">
                        Expected status
                      </label>
                      <Input
                        id="m-status"
                        value={expectedStatus}
                        onChange={(e) => setExpectedStatus(e.target.value)}
                        placeholder="200 (default 200-399)"
                      />
                    </div>

                    <div className="flex items-end pb-1">
                      <label className="flex cursor-pointer items-center gap-2 text-xs">
                        <Switch checked={followRedirects} onCheckedChange={setFollowRedirects} />
                        <span>Follow redirects</span>
                      </label>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label htmlFor="m-kw" className="text-xs font-medium">
                        Body must contain keyword
                      </label>
                      <Input
                        id="m-kw"
                        value={keyword}
                        onChange={(e) => setKeyword(e.target.value)}
                        placeholder='e.g. "ok"'
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="m-kwa" className="text-xs font-medium">
                        Body must NOT contain
                      </label>
                      <Input
                        id="m-kwa"
                        value={keywordAbsent}
                        onChange={(e) => setKeywordAbsent(e.target.value)}
                        placeholder="e.g. Maintenance"
                      />
                    </div>
                  </div>

                  {method !== "GET" && method !== "HEAD" && (
                    <div className="space-y-1.5">
                      <label htmlFor="m-body" className="text-xs font-medium">
                        Request body
                      </label>
                      <textarea
                        id="m-body"
                        rows={3}
                        value={body}
                        onChange={(e) => setBody(e.target.value)}
                        placeholder='{"ping": true}'
                        className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    </div>
                  )}

                  {/* Custom Headers */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium">Request headers</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setHeaders((prev) => [...prev, { key: "", value: "" }])}
                      >
                        <Plus className="size-3.5" /> Add header
                      </Button>
                    </div>
                    {headers.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <Input
                          value={row.key}
                          onChange={(e) =>
                            setHeaders((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)),
                            )
                          }
                          placeholder="Header name"
                          className="h-8 text-xs"
                        />
                        <Input
                          value={row.value}
                          onChange={(e) =>
                            setHeaders((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                            )
                          }
                          placeholder="Value or ${SECRET_NAME}"
                          className="h-8 text-xs"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 shrink-0 text-muted-foreground hover:text-down"
                          onClick={() => setHeaders((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label="Remove header"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>

                  {/* JSON assertions */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium">JSON body assertions</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() =>
                          setAssertions((prev) => [
                            ...prev,
                            { path: "", mode: "equals", value: "" },
                          ])
                        }
                      >
                        <Plus className="size-3.5" /> Add assertion
                      </Button>
                    </div>
                    {assertions.map((row, idx) => (
                      <div key={idx} className="grid grid-cols-[1fr_105px_1fr_auto] items-center gap-2">
                        <Input
                          value={row.path}
                          onChange={(e) =>
                            setAssertions((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, path: e.target.value } : r)),
                            )
                          }
                          placeholder="status or db.ok"
                          className="h-8 text-xs"
                        />
                        <Select
                          value={row.mode}
                          onValueChange={(v) =>
                            setAssertions((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, mode: v as "equals" | "contains" } : r,
                              ),
                            )
                          }
                        >
                          <SelectTrigger className="h-8 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="equals">equals</SelectItem>
                            <SelectItem value="contains">contains</SelectItem>
                          </SelectContent>
                        </Select>
                        <Input
                          value={row.value}
                          onChange={(e) =>
                            setAssertions((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                            )
                          }
                          placeholder="ok / true / 200"
                          className="h-8 text-xs"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 shrink-0 text-muted-foreground hover:text-down"
                          onClick={() => setAssertions((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label="Remove assertion"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {/* Thresholds */}
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <label htmlFor="m-timeout" className="text-xs font-medium">
                    Timeout (ms)
                  </label>
                  <Input
                    id="m-timeout"
                    type="number"
                    min={1000}
                    max={30000}
                    value={timeoutMs}
                    onChange={(e) => setTimeoutMs(e.target.value)}
                    placeholder="10000"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="m-retries" className="text-xs font-medium">
                    Retries
                  </label>
                  <Input
                    id="m-retries"
                    type="number"
                    min={0}
                    max={5}
                    value={retries}
                    onChange={(e) => setRetries(e.target.value)}
                    placeholder="2"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="m-degraded" className="text-xs font-medium">
                    Degraded threshold (ms)
                  </label>
                  <Input
                    id="m-degraded"
                    type="number"
                    min={0}
                    max={60000}
                    value={degradedThresholdMs}
                    onChange={(e) => setDegradedThresholdMs(e.target.value)}
                    placeholder="2000"
                  />
                </div>
              </div>

              {(sslEnabled || domainEnabled) && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {sslEnabled && (
                    <div className="space-y-1.5">
                      <label htmlFor="m-ssl-warn" className="text-xs font-medium">
                        SSL warn days
                      </label>
                      <Input
                        id="m-ssl-warn"
                        type="number"
                        min={1}
                        max={365}
                        value={sslWarnDays}
                        onChange={(e) => setSslWarnDays(e.target.value)}
                        placeholder="30"
                      />
                    </div>
                  )}
                  {domainEnabled && (
                    <div className="space-y-1.5">
                      <label htmlFor="m-dom-warn" className="text-xs font-medium">
                        Domain warn days (comma-separated)
                      </label>
                      <Input
                        id="m-dom-warn"
                        value={domainWarnDays}
                        onChange={(e) => setDomainWarnDays(e.target.value)}
                        placeholder="30, 15, 7"
                      />
                    </div>
                  )}
                </div>
              )}

              {isEdit && (
                <label className="flex cursor-pointer items-center justify-between rounded-lg border border-border px-3 py-2 text-xs">
                  <div>
                    <p className="font-medium">Pause monitoring</p>
                    <p className="text-muted-foreground">
                      Keep this monitor configured without running checks or alerts.
                    </p>
                  </div>
                  <Switch checked={paused} onCheckedChange={setPaused} />
                </label>
              )}
            </div>
          )}
        </div>
      </form>
    </Dialog>
  );
}
