import { describe, expect, it } from "vitest";
import type { HistoryPoint } from "@blip/shared";
import { applyCheck, appendHistory, emptyRollup, metricsFromRollup } from "../src/incremental.js";

const T = Date.parse("2026-01-01T00:00:00.000Z");
const point: HistoryPoint = { t: new Date(T).toISOString(), s: "up", ms: 42, c: 200 };

describe("incremental monitor metrics", () => {
  it("updates metrics without depending on the points table", () => {
    const rollup = applyCheck(emptyRollup(), point.s, point.ms, T);
    const metrics = metricsFromRollup(rollup, [point], T);

    expect(Object.keys(rollup.buckets)).toHaveLength(1);
    expect(metrics.uptime24h).toBe(1);
    expect(metrics.avgResponse24h).toBe(42);
    expect(metrics.spark).toEqual(["up"]);
  });

  it("keeps per-monitor state independent at 20 monitors", () => {
    const states = Array.from({ length: 20 }, () => applyCheck(emptyRollup(), "down", null, T));
    expect(states).toHaveLength(20);
    expect(states.every((state) => Object.keys(state.buckets).length === 1)).toBe(true);
  });

  it("trims history to the configured window and point limit", () => {
    const old: HistoryPoint = { t: new Date(T - 8 * 24 * 60 * 60 * 1000).toISOString(), s: "down", ms: null };
    const current: HistoryPoint = { ...point, t: new Date(T).toISOString() };
    expect(appendHistory([old], current, T, 45)).toEqual([current]);
  });
});
