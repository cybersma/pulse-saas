import type { DailyRollup, HistoryPoint, Status } from "@blip/shared";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOURLY_RETENTION_MS = 7 * DAY_MS;
const RETENTION_MS = 90 * DAY_MS;

export interface RollupBucket {
  start: number;
  up: number;
  down: number;
  degraded: number;
  msSum: number;
  msCount: number;
}

export interface MonitorRollup {
  version: 1;
  buckets: Record<string, RollupBucket>;
}

export interface IncrementalMetrics {
  uptime24h: number;
  uptime7d: number;
  uptime30d: number;
  uptime90d: number;
  avgResponse24h: number | null;
  spark: Status[];
}

export function emptyRollup(): MonitorRollup {
  return { version: 1, buckets: {} };
}

function bucketStart(timestamp: number): number {
  return Math.floor(timestamp / HOUR_MS) * HOUR_MS;
}

function dayStart(timestamp: number): number {
  return Math.floor(timestamp / DAY_MS) * DAY_MS;
}

function addStatus(bucket: RollupBucket, status: Status, responseTime: number | null): void {
  bucket[status] += 1;
  if (responseTime !== null && Number.isFinite(responseTime)) {
    bucket.msSum += responseTime;
    bucket.msCount += 1;
  }
}

/**
 * Apply one check point to the incremental rollup.
 *
 * Keeps hourly buckets for the most recent 7 days (exact 24h & 7d windows) and
 * compacts buckets older than 7 days into 1 daily bucket per UTC day up to 90
 * days. This shrinks the serialized JSON ~9x (~20 KB vs ~185 KB) to stay well
 * within Cloudflare Workers Free Plan's 10 ms CPU budget.
 */
export function applyCheck(
  previous: MonitorRollup | null | undefined,
  status: Status,
  responseTime: number | null,
  timestamp: number,
): MonitorRollup {
  const nextBuckets: Record<string, RollupBucket> = {};
  const cutoff = timestamp - RETENTION_MS;
  const hourlyCutoff = timestamp - HOURLY_RETENTION_MS;

  for (const value of Object.values(previous?.buckets || {})) {
    if (value.start < cutoff) continue;
    if (value.start < hourlyCutoff) {
      const ds = dayStart(value.start);
      const dk = String(ds);
      const target = nextBuckets[dk] || { start: ds, up: 0, down: 0, degraded: 0, msSum: 0, msCount: 0 };
      target.up += value.up;
      target.down += value.down;
      target.degraded += value.degraded;
      target.msSum += value.msSum;
      target.msCount += value.msCount;
      nextBuckets[dk] = target;
    } else {
      const hk = String(value.start);
      const existing = nextBuckets[hk];
      if (existing) {
        existing.up += value.up;
        existing.down += value.down;
        existing.degraded += value.degraded;
        existing.msSum += value.msSum;
        existing.msCount += value.msCount;
      } else {
        nextBuckets[hk] = { ...value };
      }
    }
  }

  const start = bucketStart(timestamp);
  const key = String(start);
  const bucket = nextBuckets[key] || { start, up: 0, down: 0, degraded: 0, msSum: 0, msCount: 0 };
  addStatus(bucket, status, responseTime);
  nextBuckets[key] = bucket;

  return { version: 1, buckets: nextBuckets };
}

function aggregate(rollup: MonitorRollup, since: number, until: number) {
  let up = 0;
  let down = 0;
  let degraded = 0;
  let msSum = 0;
  let msCount = 0;
  for (const bucket of Object.values(rollup.buckets)) {
    if (bucket.start < since || bucket.start > until) continue;
    up += bucket.up;
    down += bucket.down;
    degraded += bucket.degraded;
    msSum += bucket.msSum;
    msCount += bucket.msCount;
  }
  const total = up + down + degraded;
  return {
    uptime: total ? (up + degraded * 0.5) / total : 1,
    avgMs: msCount ? Math.round(msSum / msCount) : null,
  };
}

export function metricsFromRollup(rollup: MonitorRollup, history: HistoryPoint[], now: number): IncrementalMetrics {
  const current = now;
  return {
    uptime24h: aggregate(rollup, current - DAY_MS, current).uptime,
    uptime7d: aggregate(rollup, current - 7 * DAY_MS, current).uptime,
    uptime30d: aggregate(rollup, current - 30 * DAY_MS, current).uptime,
    uptime90d: aggregate(rollup, current - RETENTION_MS, current).uptime,
    avgResponse24h: aggregate(rollup, current - DAY_MS, current).avgMs,
    spark: history.slice(-45).map((point) => point.s),
  };
}

export function dailyRollupsFromRollup(rollup: MonitorRollup, now: number): DailyRollup[] {
  const cutoff = now - RETENTION_MS;
  const days = new Map<string, { up: number; down: number; degraded: number; msSum: number; msCount: number }>();
  for (const bucket of Object.values(rollup.buckets)) {
    if (bucket.start < cutoff) continue;
    const day = new Date(bucket.start).toISOString().slice(0, 10);
    const entry = days.get(day) || { up: 0, down: 0, degraded: 0, msSum: 0, msCount: 0 };
    entry.up += bucket.up;
    entry.down += bucket.down;
    entry.degraded += bucket.degraded;
    entry.msSum += bucket.msSum;
    entry.msCount += bucket.msCount;
    days.set(day, entry);
  }
  return [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, entry]) => {
    const total = entry.up + entry.down + entry.degraded;
    return {
      d,
      up: entry.up,
      down: entry.down,
      degraded: entry.degraded,
      total,
      uptime: total ? (entry.up + entry.degraded * 0.5) / total : 1,
      avgMs: entry.msCount ? Math.round(entry.msSum / entry.msCount) : null,
    };
  });
}

export function appendHistory(history: HistoryPoint[], point: HistoryPoint, now: number, maxPoints: number): HistoryPoint[] {
  const cutoff = new Date(now - 7 * DAY_MS).toISOString();
  return [...history, point].filter((item) => item.t >= cutoff).slice(-maxPoints);
}
