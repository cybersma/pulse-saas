import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Plus,
  Pencil,
  Pause,
  Play,
  Trash2,
  RefreshCw,
  Loader2,
} from "lucide-react";
import type { MonitorRecord, SiteSummary } from "@blip/shared";
import { useSummary } from "@/lib/data";
import {
  checkMonitorNow,
  deleteMonitor,
  patchMonitor,
  useMonitors,
  useWorkspaceSettings,
} from "@/lib/api";
import { useAuth, scopedSites } from "@/lib/auth";
import { useBrand } from "@/components/BrandProvider";
import { PageHeader } from "@/components/PageHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { MonitorFormDialog } from "@/components/MonitorFormDialog";
import { QuickCreateMonitorCard } from "@/components/QuickCreateMonitorCard";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useToast } from "@/components/ToastProvider";
import { TableSkeleton, EmptyState, ErrorState } from "@/components/States";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  responseMs,
  uptimePct,
  uptimeColor,
  siteDisplayStatus,
  expiryChip,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import { useLayoutSearch } from "@/components/AppLayout";

type SortKey =
  | "name"
  | "group"
  | "status"
  | "responseTime"
  | "ssl"
  | "domain"
  | "uptime24h"
  | "uptime7d"
  | "uptime30d";

type SortDir = "asc" | "desc";

const STATUS_ORDER: Record<string, number> = { down: 0, degraded: 1, up: 2, paused: 3 };

function sortValue(site: SiteSummary, key: SortKey): number | string {
  switch (key) {
    case "name":
      return site.name.toLowerCase();
    case "group":
      return site.group ?? "~";
    case "status":
      return STATUS_ORDER[siteDisplayStatus(site)] ?? 9;
    case "responseTime":
      return site.responseTime ?? Number.POSITIVE_INFINITY;
    case "ssl":
      return site.ssl?.daysRemaining ?? Number.POSITIVE_INFINITY;
    case "domain":
      return site.domain?.daysRemaining ?? Number.POSITIVE_INFINITY;
    case "uptime24h":
      return site.uptime24h;
    case "uptime7d":
      return site.uptime7d;
    case "uptime30d":
      return site.uptime30d;
  }
}

function SortHeader({
  label,
  sortKey,
  active,
  dir,
  onSort,
  className,
}: {
  label: string;
  sortKey: SortKey;
  active: SortKey;
  dir: SortDir;
  onSort: (k: SortKey) => void;
  className?: string;
}) {
  const isActive = active === sortKey;
  return (
    <TableHead className={className}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={cn(
          "inline-flex items-center gap-1 hover:text-foreground",
          isActive && "text-foreground",
        )}
      >
        {label}
        {isActive ? (
          dir === "asc" ? (
            <ChevronUp className="size-3.5" />
          ) : (
            <ChevronDown className="size-3.5" />
          )
        ) : (
          <ArrowUpDown className="size-3 opacity-40" />
        )}
      </button>
    </TableHead>
  );
}

function ExpiryCell({ days, soon }: { days: number | undefined; soon: boolean | undefined }) {
  if (days == null) return <span className="text-muted-foreground">—</span>;
  const chip = expiryChip(days, soon ?? false);
  return (
    <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", chip.tone)}>
      {chip.label}
    </span>
  );
}

export default function Sites() {
  const { data, error, loading, reload } = useSummary();
  const auth = useAuth();
  const { data: monitorsRes, reload: reloadMonitors } = useMonitors(auth.canManageConfig);
  const { data: settings } = useWorkspaceSettings(auth.canManageConfig);
  const { toast } = useToast();
  const search = useLayoutSearch();

  const [sortKey, setSortKey] = useState<SortKey>("status");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  // Modal & action state
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MonitorRecord | null>(null);
  const [prefill, setPrefill] = useState<{ name?: string; url?: string } | undefined>();
  const [deleteTarget, setDeleteTarget] = useState<SiteSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  useBrand(data?.brand);

  const monitorById = useMemo(() => {
    const map = new Map<string, MonitorRecord>();
    for (const m of monitorsRes?.monitors ?? []) map.set(m.id, m);
    return map;
  }, [monitorsRes]);

  const onSort = (k: SortKey) => {
    if (k === sortKey) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(k);
      setSortDir("asc");
    }
  };

  const rows = useMemo(() => {
    if (!data) return [];
    const visible = scopedSites(auth.scope, data.sites);
    const q = search.trim().toLowerCase();
    const filtered = q
      ? visible.filter(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            s.url.toLowerCase().includes(q) ||
            (s.group ?? "").toLowerCase().includes(q),
        )
      : visible;
    const sorted = [...filtered].sort((a, b) => {
      const av = sortValue(a, sortKey);
      const bv = sortValue(b, sortKey);
      if (av < bv) return sortDir === "asc" ? -1 : 1;
      if (av > bv) return sortDir === "asc" ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    return sorted;
  }, [data, auth.scope, search, sortKey, sortDir]);

  const allGroups = settings?.groups ?? data?.groups ?? [];
  const groupName = (id: string | undefined) =>
    allGroups.find((g) => g.id === id)?.name ?? id ?? "—";

  function handleSaved() {
    reload();
    reloadMonitors();
  }

  function openCreate(nextPrefill?: { name?: string; url?: string }) {
    setEditing(null);
    setPrefill(nextPrefill);
    setFormOpen(true);
  }

  function openEdit(site: SiteSummary) {
    const record = monitorById.get(site.id);
    if (record) {
      setEditing(record);
    } else {
      // Fallback when editing a site before monitors list resolves
      setEditing({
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
    setPrefill(undefined);
    setFormOpen(true);
  }

  async function handleCheckNow(site: SiteSummary) {
    setBusyId(site.id);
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
      reload();
    } catch (err) {
      toast({
        tone: "error",
        title: `Check failed for ${site.name}`,
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleTogglePause(site: SiteSummary) {
    setBusyId(site.id);
    try {
      const nextPaused = !site.paused;
      await patchMonitor(site.id, { paused: nextPaused });
      toast({
        tone: "info",
        title: nextPaused ? `Paused "${site.name}"` : `Resumed "${site.name}"`,
      });
      handleSaved();
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not update monitor",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteMonitor(deleteTarget.id);
      toast({
        tone: "success",
        title: `Deleted "${deleteTarget.name}"`,
      });
      setDeleteTarget(null);
      handleSaved();
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not delete monitor",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setDeleting(false);
    }
  }

  const quota = monitorsRes?.quota;
  const limitReached = quota != null && quota.limit !== null && quota.used >= quota.limit;

  return (
    <div>
      <PageHeader
        title="Sites"
        description="Every monitored target with response time, certificate and uptime windows."
        actions={
          auth.canManageConfig ? (
            <>
              {quota && quota.limit !== null && (
                <Badge variant="secondary" className="py-1 text-xs tabular-nums">
                  {quota.used} / {quota.limit} monitors
                </Badge>
              )}
              <Button
                type="button"
                disabled={limitReached}
                title={limitReached ? `Limit reached (${quota?.used}/${quota?.limit})` : undefined}
                onClick={() => openCreate()}
              >
                <Plus className="size-4" />
                Add monitor
              </Button>
            </>
          ) : undefined
        }
      />

      {loading ? (
        <TableSkeleton />
      ) : error && !data ? (
        <ErrorState message={error.message} onRetry={reload} />
      ) : rows.length === 0 ? (
        search ? (
          <EmptyState title="No sites match your search" hint="Try a different query." />
        ) : auth.canManageConfig ? (
          <QuickCreateMonitorCard onCreated={handleSaved} onOpenAdvanced={(p) => openCreate(p)} />
        ) : (
          <EmptyState
            title="No sites configured"
            hint="Ask a workspace admin to add monitors from the Pulse dashboard."
          />
        )
      ) : (
        <Card className="overflow-hidden p-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <SortHeader label="Site" sortKey="name" active={sortKey} dir={sortDir} onSort={onSort} />
                <SortHeader label="Group" sortKey="group" active={sortKey} dir={sortDir} onSort={onSort} />
                <SortHeader label="Status" sortKey="status" active={sortKey} dir={sortDir} onSort={onSort} />
                <SortHeader
                  label="Response"
                  sortKey="responseTime"
                  active={sortKey}
                  dir={sortDir}
                  onSort={onSort}
                  className="text-right [&>button]:justify-end [&>button]:w-full"
                />
                <SortHeader label="SSL" sortKey="ssl" active={sortKey} dir={sortDir} onSort={onSort} />
                <SortHeader label="Domain" sortKey="domain" active={sortKey} dir={sortDir} onSort={onSort} />
                <SortHeader label="24h" sortKey="uptime24h" active={sortKey} dir={sortDir} onSort={onSort} />
                <SortHeader label="7d" sortKey="uptime7d" active={sortKey} dir={sortDir} onSort={onSort} />
                <SortHeader label="30d" sortKey="uptime30d" active={sortKey} dir={sortDir} onSort={onSort} />
                {auth.canManageConfig && (
                  <TableHead className="text-right">Actions</TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((site) => {
                const isBusy = busyId === site.id;
                return (
                  <TableRow key={site.id}>
                    <TableCell>
                      <Link to={`/sites/${site.id}`} className="group block min-w-0">
                        <span className="inline-flex items-center gap-1.5 font-medium group-hover:text-primary">
                          {site.name}
                          {site.runner === "agent" && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                              Local
                            </span>
                          )}
                        </span>
                        <span className="block max-w-xs truncate text-xs text-muted-foreground">
                          {site.url}
                        </span>
                      </Link>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {groupName(site.group)}
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={siteDisplayStatus(site)} />
                    </TableCell>
                    <TableCell className="text-right font-medium tabular-nums">
                      {responseMs(site.responseTime)}
                    </TableCell>
                    <TableCell>
                      <ExpiryCell days={site.ssl?.daysRemaining} soon={site.ssl?.expiringSoon} />
                    </TableCell>
                    <TableCell>
                      <ExpiryCell days={site.domain?.daysRemaining} soon={site.domain?.expiringSoon} />
                    </TableCell>
                    <TableCell className={cn("tabular-nums", uptimeColor(site.uptime24h))}>
                      {uptimePct(site.uptime24h)}
                    </TableCell>
                    <TableCell className={cn("tabular-nums", uptimeColor(site.uptime7d))}>
                      {uptimePct(site.uptime7d)}
                    </TableCell>
                    <TableCell className={cn("tabular-nums", uptimeColor(site.uptime30d))}>
                      {uptimePct(site.uptime30d)}
                    </TableCell>
                    {auth.canManageConfig && (
                      <TableCell className="text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            disabled={isBusy || site.paused}
                            onClick={() => void handleCheckNow(site)}
                            title="Check now"
                            aria-label={`Check ${site.name} now`}
                          >
                            {isBusy ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="size-3.5" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            disabled={isBusy}
                            onClick={() => openEdit(site)}
                            title="Edit monitor"
                            aria-label={`Edit ${site.name}`}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            disabled={isBusy}
                            onClick={() => void handleTogglePause(site)}
                            title={site.paused ? "Resume monitoring" : "Pause monitoring"}
                            aria-label={site.paused ? `Resume ${site.name}` : `Pause ${site.name}`}
                          >
                            {site.paused ? (
                              <Play className="size-3.5 text-up" />
                            ) : (
                              <Pause className="size-3.5" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8 text-muted-foreground hover:text-down"
                            disabled={isBusy}
                            onClick={() => setDeleteTarget(site)}
                            title="Delete monitor"
                            aria-label={`Delete ${site.name}`}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}

      {auth.canManageConfig && (
        <>
          <MonitorFormDialog
            open={formOpen}
            onClose={() => setFormOpen(false)}
            initial={editing}
            prefill={prefill}
            groups={allGroups}
            onSaved={handleSaved}
          />
          <ConfirmDialog
            open={deleteTarget !== null}
            onClose={() => setDeleteTarget(null)}
            onConfirm={() => void handleConfirmDelete()}
            title={`Delete "${deleteTarget?.name ?? ""}"?`}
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
