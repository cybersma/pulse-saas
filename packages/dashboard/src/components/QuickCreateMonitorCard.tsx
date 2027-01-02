import { useState, type FormEvent } from "react";
import { Plus, Play, Loader2, SlidersHorizontal, CheckCircle2, XCircle, AlertTriangle } from "lucide-react";
import type { MonitorTestResult } from "@blip/shared";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { createMonitor, testMonitorConfig } from "@/lib/api";
import { useToast } from "@/components/ToastProvider";
import { useLang, tr } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface QuickCreateMonitorCardProps {
  onCreated?: () => void;
  onOpenAdvanced?: (prefill: { name: string; url: string }) => void;
}

/**
 * First-run onboarding card rendered inline when a workspace has zero monitors.
 * Lets users start monitoring their first URL in seconds without touching YAML.
 */
export function QuickCreateMonitorCard({
  onCreated,
  onOpenAdvanced,
}: QuickCreateMonitorCardProps) {
  const { toast } = useToast();
  const [lang] = useLang();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [ssl, setSsl] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MonitorTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleTest() {
    setError(null);
    setTestResult(null);
    if (!name.trim() || !url.trim()) {
      setError(tr(lang, "Vui lòng nhập tên mục giám sát và đường dẫn URL trước.", "Enter both a monitor name and target URL first."));
      return;
    }
    setTesting(true);
    try {
      const res = await testMonitorConfig({
        name: name.trim(),
        url: url.trim(),
        type: "http",
        ssl,
        public: true,
      });
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr(lang, "Kiểm tra thử thất bại", "Test check failed"));
    } finally {
      setTesting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const res = await createMonitor({
        name: name.trim(),
        url: url.trim(),
        type: "http",
        ssl,
        public: true,
      });
      toast({
        tone: "success",
        title: tr(lang, `Đã thêm "${res.monitor.config.name}"`, `Added "${res.monitor.config.name}"`),
        description: res.checkResult
          ? `${tr(lang, "Kiểm tra lần đầu", "Initial check")}: ${res.checkResult.status.toUpperCase()}${
              res.checkResult.responseTime != null ? ` (${res.checkResult.responseTime} ms)` : ""
            }`
          : tr(lang, "Đã bắt đầu giám sát.", "Monitoring started."),
      });
      setName("");
      setUrl("");
      setTestResult(null);
      onCreated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr(lang, "Không thể tạo mục giám sát", "Could not create monitor"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="border-primary/30">
      <CardHeader>
        <CardTitle className="text-lg">{tr(lang, "Thêm mục giám sát đầu tiên", "Add your first monitor")}</CardTitle>
        <CardDescription>
          {tr(
            lang,
            "Nhập địa chỉ website hoặc API để tự động kiểm tra uptime, độ trễ và chứng chỉ SSL mỗi 5 phút.",
            "Enter a website or API endpoint to start checking uptime, latency, and SSL certificates every 5 minutes.",
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="quick-name" className="text-xs font-medium">
                {tr(lang, "Tên mục giám sát", "Monitor name")} <span className="text-down">*</span>
              </label>
              <Input
                id="quick-name"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr(lang, "vd: Website công ty", "e.g. Company Website")}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="quick-url" className="text-xs font-medium">
                {tr(lang, "Đường dẫn URL", "Target URL")} <span className="text-down">*</span>
              </label>
              <Input
                id="quick-url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Switch checked={ssl} onCheckedChange={setSsl} />
              <span>{tr(lang, "Theo dõi thời hạn chứng chỉ TLS/SSL", "Also monitor TLS/SSL certificate expiry")}</span>
            </label>
            {onOpenAdvanced && (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={() => onOpenAdvanced({ name, url })}
              >
                <SlidersHorizontal className="size-3.5" />
                {tr(lang, "Tùy chọn nâng cao (TCP, headers, JSON)", "Advanced options (TCP, headers, JSON assertions)")}
              </Button>
            )}
          </div>

          {testResult && (
            <div
              className={cn(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                testResult.status === "up" && "border-up/40 bg-up-soft text-up",
                testResult.status === "degraded" && "border-degraded/40 bg-degraded-soft text-degraded",
                testResult.status === "down" && "border-down/40 bg-down-soft text-down",
              )}
            >
              {testResult.status === "up" ? (
                <CheckCircle2 className="size-4 shrink-0" />
              ) : testResult.status === "degraded" ? (
                <AlertTriangle className="size-4 shrink-0" />
              ) : (
                <XCircle className="size-4 shrink-0" />
              )}
              <span>
                {testResult.status.toUpperCase()}
                {testResult.httpStatus !== undefined ? ` · HTTP ${testResult.httpStatus}` : ""}
                {testResult.responseTime !== null ? ` · ${testResult.responseTime} ms` : ""}
                {testResult.error ? ` — ${testResult.error}` : ""}
              </span>
            </div>
          )}

          {error && (
            <p className="rounded-lg border border-down/40 bg-down-soft px-3 py-2 text-xs text-down">
              {error}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
              {tr(lang, "Bắt đầu giám sát", "Start monitoring")}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleTest()}
              disabled={saving || testing}
            >
              {testing ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
              {tr(lang, "Kiểm tra thử", "Test check")}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
