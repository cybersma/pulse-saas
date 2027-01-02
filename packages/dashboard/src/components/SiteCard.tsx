import { Link } from "react-router-dom";
import type { SiteSummary } from "@blip/shared";
import { ShieldCheck, ArrowUpRight, Radio, HeartPulse } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { StatusBadge } from "@/components/StatusBadge";
import { UptimeBar } from "@/components/UptimeBar";
import {
  responseMs,
  uptimePct,
  uptimeColor,
  siteDisplayStatus,
  expiryChip,
  relativeTime,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import { useLang, tr } from "@/lib/i18n";

/** Overview grid card for a single monitored site. */
export function SiteCard({ site }: { site: SiteSummary }) {
  const [lang] = useLang();
  const ds = siteDisplayStatus(site);
  const ssl = site.ssl ? expiryChip(site.ssl.daysRemaining, site.ssl.expiringSoon) : null;
  const m = site.metrics;
  const metricChips: string[] = [];
  if (m) {
    if (typeof m.cpuPct === "number") metricChips.push(`CPU ${Math.round(m.cpuPct)}%`);
    if (typeof m.memPct === "number") metricChips.push(`RAM ${Math.round(m.memPct)}%`);
    if (typeof m.diskMaxPct === "number") metricChips.push(`Disk ${Math.round(m.diskMaxPct)}%`);
    if (typeof m.batteryPct === "number") metricChips.push(`Bat ${Math.round(m.batteryPct)}%`);
    if (typeof m.tonerPct === "number") metricChips.push(`Toner ${Math.round(m.tonerPct)}%`);
  }

  return (
    <Card className="group transition-shadow hover:shadow-md">
      <CardContent className="space-y-4 py-5">
        <div className="flex items-start justify-between gap-3">
          <Link to={`/sites/${site.id}`} className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate font-semibold leading-tight tracking-tight group-hover:text-primary">
                {site.name}
              </h3>
              {site.type === "snmp" && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  <Radio className="size-2.5" />
                  SNMP
                </span>
              )}
              {site.type === "heartbeat" && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  <HeartPulse className="size-2.5" />
                  Heartbeat
                </span>
              )}
              {site.runner === "agent" && site.type !== "snmp" && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  Local
                </span>
              )}
              <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
            </div>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{site.url}</p>
          </Link>
          <StatusBadge status={ds} />
        </div>

        {metricChips.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {metricChips.slice(0, 4).map((chip) => (
              <span
                key={chip}
                className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-foreground"
              >
                {chip}
              </span>
            ))}
          </div>
        )}

        <div className="flex items-end justify-between">
          <div>
            <p className="text-xs text-muted-foreground">
              {site.type === "heartbeat" ? tr(lang, "Thời lượng", "Duration") : tr(lang, "Phản hồi", "Response")}
            </p>
            <p className="text-lg font-semibold tabular-nums">
              {responseMs(site.responseTime)}
            </p>
          </div>
          <div className="text-right">
            <p className="text-xs text-muted-foreground">{tr(lang, "Uptime 90 ngày", "90-day uptime")}</p>
            <p className={cn("text-lg font-semibold tabular-nums", uptimeColor(site.uptime90d))}>
              {uptimePct(site.uptime90d)}
            </p>
          </div>
        </div>

        <UptimeBar spark={site.spark} days={45} className="h-6" />

        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {site.type === "heartbeat"
              ? site.heartbeat?.lastPingAt
                ? `${tr(lang, "Ping gần nhất", "Last ping")} ${relativeTime(site.heartbeat.lastPingAt, lang)}`
                : tr(lang, "Đang chờ ping đầu tiên", "Waiting for first ping")
              : `${tr(lang, "Kiểm tra", "Checked")} ${relativeTime(site.lastChecked, lang)}`}
          </span>
          {ssl && (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium",
                ssl.tone,
              )}
              title={`SSL certificate: ${ssl.label === "Expired" ? "expired" : ssl.label + " remaining"}`}
            >
              <ShieldCheck className="size-3" />
              SSL {ssl.label}
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
