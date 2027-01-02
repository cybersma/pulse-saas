import { useMemo, useState } from "react";
import {
  Activity,
  ArrowUpCircle,
  ArrowDownCircle,
  Gauge,
  AlertTriangle,
  Plus,
} from "lucide-react";
import { useSummary } from "@/lib/data";
import { useMonitors, useWorkspaceSettings } from "@/lib/api";
import { useAuth, scopedSites } from "@/lib/auth";
import { useBrand } from "@/components/BrandProvider";
import { PageHeader } from "@/components/PageHeader";
import { OverallBanner } from "@/components/OverallBanner";
import { StatCard } from "@/components/StatCard";
import { SiteCard } from "@/components/SiteCard";
import { MonitorFormDialog } from "@/components/MonitorFormDialog";
import { QuickCreateMonitorCard } from "@/components/QuickCreateMonitorCard";
import { CardGridSkeleton, EmptyState, ErrorState } from "@/components/States";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { uptimePct, uptimeColor } from "@/lib/format";
import { useLayoutSearch } from "@/components/AppLayout";
import { useLang, tr } from "@/lib/i18n";
import { overallStatus } from "@blip/shared";

export default function Overview() {
  const [lang] = useLang();
  const { data, error, loading, reload } = useSummary();
  const auth = useAuth();
  const { data: monitorsRes, reload: reloadMonitors } = useMonitors(auth.canManageConfig);
  const { data: settings } = useWorkspaceSettings(auth.canManageConfig);
  const search = useLayoutSearch();
  const [group, setGroup] = useState<string>("all");
  const [formOpen, setFormOpen] = useState(false);
  const [prefill, setPrefill] = useState<{ name?: string; url?: string } | undefined>();

  useBrand(data?.brand);

  const visibleSites = useMemo(
    () => (data ? scopedSites(auth.scope, data.sites) : []),
    [data, auth.scope],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return visibleSites.filter((s) => {
      if (group !== "all" && s.group !== group) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.url.toLowerCase().includes(q) ||
        (s.tags ?? []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [visibleSites, search, group]);

  // Recompute KPIs over the scoped (visible) set so CLIENT/VIEWER see their own.
  const totals = useMemo(() => {
    const up = visibleSites.filter((s) => !s.paused && s.status === "up").length;
    const down = visibleSites.filter((s) => !s.paused && s.status === "down").length;
    const degraded = visibleSites.filter((s) => !s.paused && s.status === "degraded").length;
    const active = visibleSites.filter((s) => !s.paused);
    const uptime =
      active.length > 0
        ? active.reduce((acc, s) => acc + s.uptime24h, 0) / active.length
        : null;
    return { sites: visibleSites.length, up, down, degraded, uptime };
  }, [visibleSites]);

  const overall = useMemo(
    () =>
      overallStatus(
        visibleSites.filter((s) => !s.paused).map((s) => s.status),
      ),
    [visibleSites],
  );

  const groups = useMemo(() => {
    if (!data) return [];
    const visibleGroupIds = new Set(visibleSites.map((s) => s.group).filter(Boolean));
    return data.groups.filter((g) => visibleGroupIds.has(g.id));
  }, [data, visibleSites]);

  const allGroups = settings?.groups ?? data?.groups ?? [];
  const quota = monitorsRes?.quota;
  const limitReached = quota != null && quota.limit !== null && quota.used >= quota.limit;

  function handleSaved() {
    reload();
    reloadMonitors();
  }

  if (loading) {
    return (
      <div className="space-y-6">
        <PageHeader title={tr(lang, "Tổng quan", "Overview")} description={tr(lang, "Tình trạng hoạt động trực tiếp của các hệ thống đang giám sát.", "Live health across every monitored target.")} />
        <Skeleton className="h-20 w-full rounded-xl" />
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-xl" />
          ))}
        </div>
        <CardGridSkeleton />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="space-y-6">
        <PageHeader title="Overview" />
        <ErrorState message={error.message} onRetry={reload} />
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="space-y-6">
      <PageHeader
        title={tr(lang, "Tổng quan", "Overview")}
        description={tr(lang, "Tình trạng hoạt động trực tiếp của các hệ thống đang giám sát.", "Live health across every monitored target.")}
        actions={
          auth.canManageConfig ? (
            <>
              {quota && quota.limit !== null && (
                <Badge variant="secondary" className="py-1 text-xs tabular-nums">
                  {quota.used} / {quota.limit} {tr(lang, "mục giám sát", "monitors")}
                </Badge>
              )}
              <Button
                type="button"
                disabled={limitReached}
                title={limitReached ? tr(lang, `Đã đạt giới hạn (${quota?.used}/${quota?.limit})`, `Limit reached (${quota?.used}/${quota?.limit})`) : undefined}
                onClick={() => {
                  setPrefill(undefined);
                  setFormOpen(true);
                }}
              >
                <Plus className="size-4" />
                {tr(lang, "Thêm mục giám sát", "Add monitor")}
              </Button>
            </>
          ) : undefined
        }
      />

      <OverallBanner status={overall} generatedAt={data.generatedAt} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <StatCard label={tr(lang, "Tổng mục giám sát", "Total sites")} value={totals.sites} icon={<Activity className="size-5" />} />
        <StatCard
          label={tr(lang, "Hoạt động", "Up")}
          value={totals.up}
          tone="text-up"
          icon={<ArrowUpCircle className="size-5 text-up" />}
        />
        <StatCard
          label={tr(lang, "Gián đoạn", "Down")}
          value={totals.down}
          tone={totals.down > 0 ? "text-down" : undefined}
          icon={<ArrowDownCircle className="size-5 text-down" />}
        />
        <StatCard
          label={tr(lang, "Chậm", "Degraded")}
          value={totals.degraded}
          tone={totals.degraded > 0 ? "text-degraded" : undefined}
          icon={<AlertTriangle className="size-5 text-degraded" />}
        />
        <StatCard
          label="Uptime (24h)"
          value={uptimePct(totals.uptime)}
          tone={uptimeColor(totals.uptime)}
          icon={<Gauge className="size-5" />}
        />
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-lg font-semibold tracking-tight">
          {tr(lang, "Danh sách giám sát", "Sites")}
          {filtered.length !== visibleSites.length && (
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              {filtered.length} / {visibleSites.length}
            </span>
          )}
        </h2>
        {groups.length > 0 && (
          <Select value={group} onValueChange={setGroup}>
            <SelectTrigger className="w-full sm:w-52">
              <SelectValue placeholder={tr(lang, "Tất cả nhóm", "All groups")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{tr(lang, "Tất cả nhóm", "All groups")}</SelectItem>
              {groups.map((g) => (
                <SelectItem key={g.id} value={g.id}>
                  {g.icon ? `${g.icon} ${g.name}` : g.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {filtered.length === 0 ? (
        search || group !== "all" ? (
          <EmptyState
            title={tr(lang, "Không có mục giám sát phù hợp", "No sites match your filter")}
            hint={tr(lang, "Hãy thử từ khóa hoặc nhóm khác.", "Try a different search query or group.")}
          />
        ) : auth.canManageConfig ? (
          <QuickCreateMonitorCard
            onCreated={handleSaved}
            onOpenAdvanced={(p) => {
              setPrefill(p);
              setFormOpen(true);
            }}
          />
        ) : (
          <EmptyState
            title={tr(lang, "Chưa có mục giám sát nào", "No monitors configured yet")}
            hint={tr(lang, "Liên hệ quản trị viên workspace để thêm mục giám sát từ trang Pulse.", "Ask a workspace admin to add monitors from the Pulse dashboard.")}
          />
        )
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {filtered.map((site) => (
            <SiteCard key={site.id} site={site} />
          ))}
        </div>
      )}

      {auth.canManageConfig && (
        <MonitorFormDialog
          open={formOpen}
          onClose={() => setFormOpen(false)}
          prefill={prefill}
          groups={allGroups}
          onSaved={handleSaved}
        />
      )}
    </div>
  );
}
