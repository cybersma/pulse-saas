import { useCallback, useEffect, useState } from "react";
import type {
  AgentCreateResponse,
  AgentListResponse,
  AgentRecord,
  ChannelRecord,
  ChannelUpsertInput,
  MonitorListResponse,
  MonitorRecord,
  MonitorTestResult,
  SiteConfig,
  WorkspaceSettings,
} from "@blip/shared";
import { notifyDataChanged } from "@/lib/data";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers,
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string"
        ? parsed.error
        : `Request failed (${res.status})`;
    throw new ApiError(msg, res.status);
  }
  return parsed as T;
}

// ---------------------------------------------------------------------------
// Monitors API
// ---------------------------------------------------------------------------

export async function fetchMonitors(): Promise<MonitorListResponse> {
  return apiRequest<MonitorListResponse>("/api/monitors");
}

export async function fetchMonitor(id: string): Promise<MonitorRecord> {
  const res = await apiRequest<{ monitor: MonitorRecord }>(`/api/monitors/${encodeURIComponent(id)}`);
  return res.monitor;
}

export async function createMonitor(
  config: SiteConfig,
): Promise<{ monitor: MonitorRecord; checkResult?: MonitorTestResult }> {
  const res = await apiRequest<{ monitor: MonitorRecord; checkResult?: MonitorTestResult }>(
    "/api/monitors",
    { method: "POST", body: JSON.stringify({ config }) },
  );
  notifyDataChanged();
  return res;
}

export async function updateMonitor(id: string, config: SiteConfig): Promise<MonitorRecord> {
  const res = await apiRequest<{ monitor: MonitorRecord }>(
    `/api/monitors/${encodeURIComponent(id)}`,
    { method: "PUT", body: JSON.stringify({ config }) },
  );
  notifyDataChanged();
  return res.monitor;
}

export async function patchMonitor(
  id: string,
  patch: { paused?: boolean; public?: boolean },
): Promise<MonitorRecord> {
  const res = await apiRequest<{ monitor: MonitorRecord }>(
    `/api/monitors/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
  notifyDataChanged();
  return res.monitor;
}

export async function deleteMonitor(id: string): Promise<void> {
  await apiRequest<{ ok: boolean }>(`/api/monitors/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  notifyDataChanged();
}

export async function checkMonitorNow(id: string): Promise<MonitorTestResult> {
  const res = await apiRequest<MonitorTestResult>(
    `/api/monitors/${encodeURIComponent(id)}/check`,
    { method: "POST" },
  );
  notifyDataChanged();
  return res;
}

export async function testMonitorConfig(config: SiteConfig): Promise<MonitorTestResult> {
  return apiRequest<MonitorTestResult>("/api/monitors/test", {
    method: "POST",
    body: JSON.stringify({ config }),
  });
}

// ---------------------------------------------------------------------------
// Workspace Settings API
// ---------------------------------------------------------------------------

export async function fetchWorkspaceSettings(): Promise<WorkspaceSettings> {
  return apiRequest<WorkspaceSettings>("/api/settings");
}

export async function saveWorkspaceSettings(settings: WorkspaceSettings): Promise<WorkspaceSettings> {
  const saved = await apiRequest<WorkspaceSettings>("/api/settings", {
    method: "PUT",
    body: JSON.stringify(settings),
  });
  notifyDataChanged();
  return saved;
}

// ---------------------------------------------------------------------------
// Notification Channels API
// ---------------------------------------------------------------------------

export async function fetchChannels(): Promise<ChannelRecord[]> {
  const res = await apiRequest<{ channels: ChannelRecord[] }>("/api/channels");
  return res.channels;
}

export async function createChannel(input: ChannelUpsertInput): Promise<ChannelRecord> {
  const res = await apiRequest<{ channel: ChannelRecord }>("/api/channels", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.channel;
}

export async function updateChannel(id: string, input: ChannelUpsertInput): Promise<ChannelRecord> {
  const res = await apiRequest<{ channel: ChannelRecord }>(
    `/api/channels/${encodeURIComponent(id)}`,
    { method: "PUT", body: JSON.stringify(input) },
  );
  return res.channel;
}

export async function deleteChannel(id: string): Promise<void> {
  await apiRequest<{ ok: boolean }>(`/api/channels/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function testChannel(id: string): Promise<{ ok: boolean; error?: string }> {
  return apiRequest<{ ok: boolean; error?: string }>(
    `/api/channels/${encodeURIComponent(id)}/test`,
    { method: "POST" },
  );
}

// ---------------------------------------------------------------------------
// React Hooks
// ---------------------------------------------------------------------------

export function useMonitors(enabled = true) {
  const [data, setData] = useState<MonitorListResponse | undefined>();
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<Error | undefined>();
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading((prev) => (data === undefined ? true : prev));
    void fetchMonitors()
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(undefined);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, tick]);

  return { data, loading, error, reload };
}

export function useWorkspaceSettings(enabled = true) {
  const [data, setData] = useState<WorkspaceSettings | undefined>();
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<Error | undefined>();
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading((prev) => (data === undefined ? true : prev));
    void fetchWorkspaceSettings()
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(undefined);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, tick]);

  return { data, loading, error, reload, setData };
}

export function useChannels(enabled = true) {
  const [data, setData] = useState<ChannelRecord[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<Error | undefined>();
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void fetchChannels()
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(undefined);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [enabled, tick]);

  return { data, loading, error, reload };
}

// ---------------------------------------------------------------------------
// Local Agents API
// ---------------------------------------------------------------------------

export async function fetchAgents(): Promise<AgentListResponse> {
  return apiRequest<AgentListResponse>("/api/agents");
}

export async function createAgent(name: string): Promise<AgentCreateResponse> {
  return apiRequest<AgentCreateResponse>("/api/agents", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export async function updateAgent(
  id: string,
  patch: { name?: string; enabled?: boolean },
): Promise<AgentRecord> {
  const res = await apiRequest<{ agent: AgentRecord }>(
    `/api/agents/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
  return res.agent;
}

export async function rotateAgentToken(id: string): Promise<AgentCreateResponse> {
  return apiRequest<AgentCreateResponse>(
    `/api/agents/${encodeURIComponent(id)}/rotate`,
    { method: "POST" },
  );
}

export async function deleteAgent(id: string): Promise<void> {
  await apiRequest<{ ok: boolean }>(`/api/agents/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function useAgents(enabled = true) {
  const [data, setData] = useState<AgentListResponse | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<Error | undefined>();
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void fetchAgents()
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(undefined);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [enabled, tick]);

  return { data, loading, error, reload };
}
