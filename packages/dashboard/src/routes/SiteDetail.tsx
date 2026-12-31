import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  ExternalLink,
  ShieldCheck,
  Globe,
  Clock,
  Gauge,
  RefreshCw,
  Pencil,
  Pause,
  Play,
  Trash2,
  Loader2,
  Radio,
  HeartPulse,
  Copy,
  Check,
} from "lucide-react";
import type { DailyRollup, HistoryPoint, MonitorRecord, SiteSummary } from "@blip/shared";
import { useSummary, useHistory } from "@/lib/data";
import {
  checkMonitorNow,
  deleteMonitor,
  fetchMonitor,
  patchMonitor,
  useWorkspaceSettings,
} from "@/lib/api";
import { useAuth, siteInScope } from "@/lib/auth";
import { useBrand } from "@/components/BrandProvider";
import { StatusBadge } from "@/components/StatusBadge";
import { UptimeBar } from "@/components/UptimeBar";
import { ResponseChart } from "@/components/charts/ResponseChart";
import { UptimeChart } from "@/components/charts/UptimeChart";
import { MonitorFormDialog } from "@/components/MonitorFormDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useToast } from "@/components/ToastProvider";
import { EmptyState, ErrorState } from "@/components/States";
import { IncidentRow } from "@/components/IncidentRow";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  responseMs,
  uptimePct,
  uptimeColor,
  siteDisplayStatus,
  dateTime,
  relativeTime,
  expiryChip,
} from "@/lib/format";
import { cn } from "@/lib/utils";

type Window = "24h" | "7d" | "30d";

function StatPill({
  icon,
  label,
  value,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
  tone?: string;
}) {
  return (
    <div className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-3.5 py-2.5">
      <span className="text-muted-foreground">{icon}</span>
      <div>
        <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</p>
        <p className={cn("text-sm font-semibold tabular-nums", tone)}>{value}</p>
      </div>
    </div>
  );
}

function ExpiryCard({
  title,
  icon,
  rows,
}: {
  title: string;
  icon: React.ReactNode;
  rows: { label: string; value: React.ReactNode }[] | null;
}) {
  return (
    <Card>
      <CardHeader className="flex-row items-center gap-2 space-y-0">
        <span className="text-muted-foreground">{icon}</span>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {rows ? (
          <dl className="space-y-2.5 text-sm">
            {rows.map((r) => (
              <div key={r.label} className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">{r.label}</dt>
                <dd className="text-right font-medium">{r.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">Not monitored for this site.</p>
        )}
      </CardContent>
    </Card>
  );
}

/** Build response-time chart series for 24h (raw points) or 7d/30d (daily rollups). */
function pointsInWindow(
  points: HistoryPoint[],
  daily: DailyRollup[],
  window: Window,
): HistoryPoint[] {
  const now = Date.now();
  if (window !== "24h" && daily.length > 1) {
    const days = window === "7d" ? 7 : 30;
    const cutoff = now - days * 86400e3;
    const dailyPoints: HistoryPoint[] = daily
      .filter((d) => {
        const t = Date.parse(`${d.d}T00:00:00Z`);
        return Number.isFinite(t) && t >= cutoff;
      })
      .map((d) => ({
        t: `${d.d}T00:00:00Z`,
        s: d.down > 0 ? "down" : d.degraded > 0 ? "degraded" : "up",
        ms: d.avgMs,
      }));
    if (dailyPoints.length > 0) return dailyPoints;
  }
  const spanMs =
    window === "24h" ? 24 * 3600e3 : window === "7d" ? 7 * 86400e3 : 30 * 86400e3;
  const cutoff = now - spanMs;
  const filtered = points.filter((p) => {
    const t = new Date(p.t).getTime();
    return Number.isFinite(t) && t >= cutoff;
  });
  return filtered.length > 1 ? filtered : points;
}

export default function SiteDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: summary, loading: summaryLoading, reload: reloadSummary } = useSummary();
  const { data: history, loading: historyLoading, error: historyError, reload } = useHistory(id);
  const auth = useAuth();
  const { data: settings } = useWorkspaceSettings(auth.canManageConfig);
  const { toast } = useToast();
  const [window, setWindow] = useState<Window>("24h");
  const [checking, setChecking] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [editRecord, setEditRecord] = useState<MonitorRecord | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pingToken, setPingToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useBrand(summary?.brand);

  const site: SiteSummary | undefined = useMemo(
    () => summary?.sites.find((s) => s.id === id),
    [summary, id],
  );

  useEffect(() => {
    if (!auth.canManageConfig || !id || site?.type !== "heartbeat") {
      setPingToken(null);
      return;
    }
    let active = true;
    void fetchMonitor(id)
      .then((rec) => {
        if (active) setPingToken(rec.config.heartbeat?.pingToken ?? null);
      })
      .catch(() => {
        if (active) setPingToken(null);
      });
    return () => {
      active = false;
    };
  }, [auth.canManageConfig, id, site?.type]);

  const incidents = useMemo(
    () => (summary?.incidents ?? []).filter((i) => i.siteId === id),
    [summary, id],
  );

  if (summaryLoading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-28 w-full rounded-xl" />
        <Skeleton className="h-80 w-full rounded-xl" />
      </div>
    );
  }

  if (!site) {
    return (
      <div className="space-y-6">
        <Button asChild variant="ghost" size="sm">
          <Link to="/">
            <ArrowLeft className="size-4" /> Back
          </Link>
        </Button>
        <EmptyState title="Site not found" hint="It may have been removed from the config." />
      </div>
    );
  }

  if (!siteInScope(auth.scope, site)) {
    return (
      <div className="space-y-6">
        <Button asChild variant="ghost" size="sm">
          <Link to="/">
            <ArrowLeft className="size-4" /> Back
          </Link>
        </Button>
        <EmptyState
          title="You don't have access to this site"
          hint="It belongs to a group outside your scope."
        />
      </div>
    );
  }

  const ds = siteDisplayStatus(site);
  const windowedPoints = history ? pointsInWindow(history.points, history.daily, window) : [];
  const sslChip = site.ssl ? expiryChip(site.ssl.daysRemaining, site.ssl.expiringSoon) : null;
  const allGroups = settings?.groups ?? summary?.groups ?? [];

  async function handleCheckNow() {
    if (!site) return;
    setChecking(true);
    try {
      const res = await checkMonitorNow(site.id);
      toast({
        tone: res.status === "down" ? "error" : "success",
        title: `${site.name}: ${res.status.toUpperCase()}`,
        description:
          res.responseTime !== null
            ? `${res.httpStatus ? `HTTP ${res.httpStatus} · ` : ""}${res.responseTime} ms`
            : res.error,
      });
      reloadSummary();
      reload();
    } catch (err) {
      toast({
        tone: "error",
        title: "Check failed",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setChecking(false);
    }
  }

  async function handleOpenEdit() {
    if (!site) return;
    try {
      const record = await fetchMonitor(site.id);
      setEditRecord(record);
    } catch {
      setEditRecord({
        id: site.id,
        enabled: true,
        createdAt: "",
        updatedAt: "",
        config: {
          id: site.id,
          name: site.name,
          url: site.url,
          group: site.group,
          description: site.description,
          tags: site.tags,
          public: site.public,
          paused: site.paused,
          ssl: Boolean(site.ssl),
          domain: Boolean(site.domain),
        },
      });
    }
    setEditOpen(true);
  }

  async function handleTogglePause() {
    if (!site) return;
    setPausing(true);
    try {
      const nextPaused = !site.paused;
      await patchMonitor(site.id, { paused: nextPaused });
      toast({
        tone: "info",
        title: nextPaused ? `Paused "${site.name}"` : `Resumed "${site.name}"`,
      });
      reloadSummary();
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not update monitor",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setPausing(false);
    }
  }

  async function handleConfirmDelete() {
    if (!site) return;
    setDeleting(true);
    try {
      await deleteMonitor(site.id);
      toast({ tone: "success", title: `Deleted "${site.name}"` });
      navigate("/sites");
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not delete monitor",
        description: err instanceof Error ? err.message : undefined,
      });
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <Button asChild variant="ghost" size="sm" className="-ml-2 w-fit">
        <Link to="/">
          <ArrowLeft className="size-4" /> Overview
        </Link>
      </Button>

      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{site.name}</h1>
            <StatusBadge status={ds} />
          </div>
          <a
            href={site.url}
            target="_blank"
            rel="noreferrer"
            className="mt-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-primary"
          >
            {site.url}
            <ExternalLink className="size-3.5" />
          </a>
          {site.error && (
            <p className="mt-2 max-w-xl rounded-md bg-down-soft px-3 py-1.5 text-sm text-down">
              {site.error}
            </p>
          )}
        </div>

        {auth.canManageConfig && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={checking || site.paused}
              onClick={() => void handleCheckNow()}
            >
              {checking ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              Check now
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleOpenEdit()}
            >
              <Pencil className="size-3.5" />
              Edit
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pausing}
              onClick={() => void handleTogglePause()}
            >
              {site.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
              {site.paused ? "Resume" : "Pause"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-down hover:bg-down-soft hover:text-down"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="size-3.5" />
              Delete
            </Button>
          </div>
        )}
      </div>

      {/* Stat pills */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <StatPill
          icon={<Clock className="size-4" />}
          label="Response"
          value={responseMs(site.responseTime)}
        />
        <StatPill
          icon={<Gauge className="size-4" />}
          label="Uptime 24h"
          value={uptimePct(site.uptime24h)}
          tone={uptimeColor(site.uptime24h)}
        />
        <StatPill
          icon={<Gauge className="size-4" />}
          label="Uptime 7d"
          value={uptimePct(site.uptime7d)}
          tone={uptimeColor(site.uptime7d)}
        />
        <StatPill
          icon={<Gauge className="size-4" />}
          label="Uptime 30d"
          value={uptimePct(site.uptime30d)}
          tone={uptimeColor(site.uptime30d)}
        />
        <StatPill
          icon={<Gauge className="size-4" />}
          label="Uptime 90d"
          value={uptimePct(site.uptime90d)}
          tone={uptimeColor(site.uptime90d)}
        />
      </div>

      {/* 90-day strip */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Last 90 days</CardTitle>
        </CardHeader>
        <CardContent>
          <UptimeBar daily={history?.daily} spark={site.spark} days={90} showLegend />
        </CardContent>
      </Card>

      {/* SNMP Telemetry Card */}
      {site.metrics && Object.keys(site.metrics).length > 0 && (
        <Card>
          <CardHeader className="flex-row items-center gap-2 space-y-0 pb-3">
            <Radio className="size-4 text-primary" />
            <CardTitle>SNMP Telemetry</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {([
                ["cpuPct", "CPU Usage"],
                ["memPct", "Memory Usage"],
                ["diskMaxPct", "Disk Usage"],
                ["batteryPct", "Battery Charge"],
                ["tonerPct", "Toner Level"],
              ] as const)
                .filter(([key]) => typeof site.metrics?.[key] === "number")
                .map(([key, label]) => {
                  const pct = Math.max(0, Math.min(100, Number(site.metrics?.[key] ?? 0)));
                  const isLowBad = key === "batteryPct" || key === "tonerPct";
                  const barTone = isLowBad
                    ? pct < 15
                      ? "bg-down"
                      : pct < 30
                        ? "bg-degraded"
                        : "bg-up"
                    : pct >= 95
                      ? "bg-down"
                      : pct >= 85
                        ? "bg-degraded"
                        : "bg-up";
                  return (
                    <div key={key} className="space-y-1.5 rounded-lg border border-border p-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">{label}</span>
                        <span className="font-semibold tabular-nums">{Math.round(pct * 10) / 10}%</span>
                      </div>
                      <div className="h-2 overflow-hidden rounded-full bg-muted">
                        <div className={cn("h-full transition-all", barTone)} style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
            </div>
            <dl className="grid gap-2 text-xs sm:grid-cols-3">
              {Object.entries(site.metrics)
                .filter(([k]) => !["cpuPct", "memPct", "diskMaxPct", "batteryPct", "tonerPct"].includes(k))
                .map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between rounded-md bg-muted/40 px-3 py-2">
                    <dt className="text-muted-foreground">{k}</dt>
                    <dd className="font-mono font-medium text-foreground">{String(v)}</dd>
                  </div>
                ))}
            </dl>
          </CardContent>
        </Card>
      )}

      {/* Backup Heartbeat Card */}
      {site.type === "heartbeat" && (
        <Card>
          <CardHeader className="flex-row items-center gap-2 space-y-0 pb-3">
            <HeartPulse className="size-4 text-primary" />
            <CardTitle>Backup Heartbeat</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border p-3">
                <dt className="text-muted-foreground">Last Ping</dt>
                <dd className="mt-1 font-semibold">
                  {site.heartbeat?.lastPingAt ? dateTime(site.heartbeat.lastPingAt) : "Waiting for first ping"}
                </dd>
              </div>
              <div className="rounded-lg border border-border p-3">
                <dt className="text-muted-foreground">Next Due</dt>
                <dd className="mt-1 font-semibold">
                  {site.heartbeat?.nextDueAt ? dateTime(site.heartbeat.nextDueAt) : "—"}
                </dd>
              </div>
              <div className="rounded-lg border border-border p-3">
                <dt className="text-muted-foreground">Last Size</dt>
                <dd className="mt-1 font-semibold tabular-nums">
                  {site.heartbeat?.lastBytes !== undefined
                    ? `${(site.heartbeat.lastBytes / (1024 * 1024)).toFixed(1)} MB`
                    : "—"}
                </dd>
              </div>
              <div className="rounded-lg border border-border p-3">
                <dt className="text-muted-foreground">Last Duration</dt>
                <dd className="mt-1 font-semibold tabular-nums">
                  {site.heartbeat?.lastDurationMs !== undefined
                    ? `${Math.round(site.heartbeat.lastDurationMs / 1000)}s`
                    : "—"}
                </dd>
              </div>
            </dl>
            {site.heartbeat?.lastMessage && (
              <p className="rounded-md bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
                {site.heartbeat.lastMessage}
              </p>
            )}
            {auth.canManageConfig && pingToken && (
              <div className="space-y-3 border-t border-border pt-3">
                {([
                  {
                    key: "url",
                    label: "Ping URL (call on success)",
                    value: `${globalThis.location.origin}/api/ping/${pingToken}`,
                  },
                  {
                    key: "linux",
                    label: "Linux / Synology Task Scheduler / Proxmox",
                    value: `curl -fsS -m 10 --retry 3 "${globalThis.location.origin}/api/ping/${pingToken}?bytes=$BACKUP_BYTES"`,
                  },
                  {
                    key: "ps",
                    label: "Windows PowerShell / Veeam Post-Job Script",
                    value: `Invoke-RestMethod -Uri "${globalThis.location.origin}/api/ping/${pingToken}" -Method Post -ContentType "application/json" -Body (@{ bytes = $sizeBytes; msg = "OK" } | ConvertTo-Json)`,
                  },
                  {
                    key: "fail",
                    label: "Optional Start / Fail hooks",
                    value: `START: ${globalThis.location.origin}/api/ping/${pingToken}/start\nFAIL:  ${globalThis.location.origin}/api/ping/${pingToken}/fail`,
                  },
                ]).map((item) => (
                  <div key={item.key} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">{item.label}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() => {
                          void navigator.clipboard.writeText(item.value).then(() => {
                            setCopiedKey(item.key);
                            globalThis.setTimeout(() => setCopiedKey(null), 1800);
                          });
                        }}
                      >
                        {copiedKey === item.key ? <Check className="size-3.5 text-up" /> : <Copy className="size-3.5" />}
                        {copiedKey === item.key ? "Copied" : "Copy"}
                      </Button>
                    </div>
                    <pre className="overflow-x-auto rounded-lg border border-border bg-muted/50 p-2.5 font-mono text-[11px] leading-relaxed">
                      <code>{item.value}</code>
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Tabs */}
      <Tabs defaultValue="response">
        <TabsList>
          <TabsTrigger value="response">Response time</TabsTrigger>
          <TabsTrigger value="uptime">Uptime</TabsTrigger>
          <TabsTrigger value="ssl">SSL &amp; domain</TabsTrigger>
          <TabsTrigger value="incidents">
            Incidents
            {incidents.length > 0 && (
              <span className="ml-1 rounded-full bg-muted px-1.5 text-[10px]">
                {incidents.length}
              </span>
            )}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="response">
          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <CardTitle>Response time</CardTitle>
              <Select value={window} onValueChange={(v) => setWindow(v as Window)}>
                <SelectTrigger className="w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="24h">Last 24h</SelectItem>
                  <SelectItem value="7d">Last 7 days</SelectItem>
                  <SelectItem value="30d">Last 30 days</SelectItem>
                </SelectContent>
              </Select>
            </CardHeader>
            <CardContent>
              {historyLoading ? (
                <Skeleton className="h-[260px] w-full" />
              ) : historyError && !history ? (
                <ErrorState message={historyError.message} onRetry={reload} />
              ) : (
                <ResponseChart points={windowedPoints} daily={window !== "24h"} />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="uptime">
          <Card>
            <CardHeader>
              <CardTitle>Daily uptime</CardTitle>
            </CardHeader>
            <CardContent>
              {historyLoading ? (
                <Skeleton className="h-[260px] w-full" />
              ) : (
                <UptimeChart daily={history?.daily ?? []} />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="ssl">
          <div className="grid gap-4 sm:grid-cols-2">
            <ExpiryCard
              title="TLS certificate"
              icon={<ShieldCheck className="size-4" />}
              rows={
                site.ssl
                  ? [
                      {
                        label: "Expires",
                        value: dateTime(site.ssl.validTo),
                      },
                      {
                        label: "Remaining",
                        value: (
                          <span className={cn("rounded-full px-2 py-0.5", sslChip?.tone)}>
                            {sslChip?.label}
                          </span>
                        ),
                      },
                      ...(site.ssl.issuer ? [{ label: "Issuer", value: site.ssl.issuer }] : []),
                      ...(site.ssl.subject ? [{ label: "Subject", value: site.ssl.subject }] : []),
                    ]
                  : null
              }
            />
            <ExpiryCard
              title="Domain registration"
              icon={<Globe className="size-4" />}
              rows={
                site.domain
                  ? [
                      { label: "Expires", value: dateTime(site.domain.expiresAt) },
                      {
                        label: "Remaining",
                        value: `${site.domain.daysRemaining} days`,
                      },
                      ...(site.domain.registrar
                        ? [{ label: "Registrar", value: site.domain.registrar }]
                        : []),
                    ]
                  : null
              }
            />
          </div>
        </TabsContent>

        <TabsContent value="incidents">
          {incidents.length === 0 ? (
            <EmptyState title="No incidents recorded" hint="This site has been healthy." />
          ) : (
            <div className="space-y-3">
              {incidents.map((inc) => (
                <IncidentRow key={inc.id} incident={inc} hideSite />
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <p className="text-xs text-muted-foreground">
        Last checked {dateTime(site.lastChecked)} · {relativeTime(site.lastChecked)}
      </p>

      {auth.canManageConfig && (
        <>
          <MonitorFormDialog
            open={editOpen}
            onClose={() => setEditOpen(false)}
            initial={editRecord}
            groups={allGroups}
            onSaved={() => {
              reloadSummary();
              reload();
            }}
          />
          <ConfirmDialog
            open={confirmDelete}
            onClose={() => setConfirmDelete(false)}
            onConfirm={() => void handleConfirmDelete()}
            title={`Delete "${site.name}"?`}
            description="This monitor will stop being checked and its active dashboard summary, rollups, and open incidents will be removed."
            confirmLabel="Delete monitor"
            destructive
            busy={deleting}
          />
        </>
      )}
    </div>
  );
}
