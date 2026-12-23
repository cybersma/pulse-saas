import { useEffect, useState, type FormEvent } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import type {
  ChannelRecord,
  ChannelType,
  ChannelUpsertInput,
  EventType,
  GroupConfig,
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
import { createChannel, updateChannel } from "@/lib/api";
import { useToast } from "@/components/ToastProvider";

interface ChannelFormDialogProps {
  open: boolean;
  onClose: () => void;
  initial?: ChannelRecord | null;
  groups?: GroupConfig[];
  onSaved: () => void;
}

const ALL_EVENTS: { id: EventType; label: string }[] = [
  { id: "down", label: "Down" },
  { id: "up", label: "Recovered" },
  { id: "degraded", label: "Degraded" },
  { id: "ssl", label: "SSL expiring" },
  { id: "domain", label: "Domain expiring" },
];

export function ChannelFormDialog({
  open,
  onClose,
  initial,
  groups = [],
  onSaved,
}: ChannelFormDialogProps) {
  const { toast } = useToast();
  const isEdit = Boolean(initial);

  const [type, setType] = useState<ChannelType>("telegram");
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);

  // Type-specific fields
  const [botToken, setBotToken] = useState("");
  const [chatId, setChatId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [emailFrom, setEmailFrom] = useState("");
  const [emailTo, setEmailTo] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookMethod, setWebhookMethod] = useState<"POST" | "PUT">("POST");
  const [headers, setHeaders] = useState<{ key: string; value: string }[]>([]);

  // Routing
  const [selectedEvents, setSelectedEvents] = useState<EventType[]>(["down", "up", "ssl", "domain"]);
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [minDownMinutes, setMinDownMinutes] = useState("");

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (initial) {
      setType(initial.type);
      setName(initial.name);
      setEnabled(initial.enabled);
      setBotToken("");
      setChatId(initial.settings.chatId ?? "");
      setApiKey("");
      setEmailFrom(initial.settings.from ?? "");
      setEmailTo((initial.settings.to ?? []).join(", "));
      setWebhookUrl("");
      setWebhookMethod(initial.settings.method ?? "POST");
      setHeaders(
        initial.settings.headers
          ? Object.entries(initial.settings.headers).map(([key, value]) => ({ key, value }))
          : [],
      );
      setSelectedEvents(initial.events ?? ["down", "up", "degraded", "ssl", "domain"]);
      setSelectedGroups(initial.groups ?? []);
      setMinDownMinutes(
        initial.minDownMinutes !== undefined ? String(initial.minDownMinutes) : "",
      );
    } else {
      setType("telegram");
      setName("");
      setEnabled(true);
      setBotToken("");
      setChatId("");
      setApiKey("");
      setEmailFrom("");
      setEmailTo("");
      setWebhookUrl("");
      setWebhookMethod("POST");
      setHeaders([]);
      setSelectedEvents(["down", "up", "ssl", "domain"]);
      setSelectedGroups([]);
      setMinDownMinutes("");
    }
  }, [open, initial]);

  function toggleEvent(ev: EventType) {
    setSelectedEvents((prev) =>
      prev.includes(ev) ? prev.filter((e) => e !== ev) : [...prev, ev],
    );
  }

  function toggleGroup(id: string) {
    setSelectedGroups((prev) =>
      prev.includes(id) ? prev.filter((g) => g !== id) : [...prev, id],
    );
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const input: ChannelUpsertInput = {
        type,
        name: name.trim(),
        enabled,
        ...(selectedEvents.length > 0 && selectedEvents.length < ALL_EVENTS.length
          ? { events: selectedEvents }
          : {}),
        ...(selectedGroups.length > 0 ? { groups: selectedGroups } : {}),
        ...(minDownMinutes.trim() ? { minDownMinutes: Number(minDownMinutes) } : {}),
        settings: {},
        secrets: {},
      };

      if (type === "telegram") {
        input.settings = { chatId: chatId.trim() };
        if (botToken.trim()) input.secrets = { botToken: botToken.trim() };
      } else if (type === "email") {
        input.settings = {
          from: emailFrom.trim(),
          to: emailTo
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        };
        if (apiKey.trim()) input.secrets = { apiKey: apiKey.trim() };
      } else if (type === "discord" || type === "slack") {
        if (webhookUrl.trim()) input.secrets = { webhookUrl: webhookUrl.trim() };
      } else if (type === "webhook") {
        const headerMap: Record<string, string> = {};
        for (const h of headers) {
          if (h.key.trim()) headerMap[h.key.trim()] = h.value;
        }
        input.settings = {
          method: webhookMethod,
          ...(Object.keys(headerMap).length > 0 ? { headers: headerMap } : {}),
        };
        if (webhookUrl.trim()) input.secrets = { url: webhookUrl.trim() };
      }

      if (isEdit && initial) {
        await updateChannel(initial.id, input);
        toast({ tone: "success", title: `Updated channel "${input.name}"` });
      } else {
        await createChannel(input);
        toast({ tone: "success", title: `Added channel "${input.name}"` });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save channel");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={saving ? () => {} : onClose}
      title={isEdit ? `Edit channel — ${initial?.name}` : "Add notification channel"}
      description="Secrets are encrypted at rest in D1 and never returned in plaintext."
      className="max-w-xl"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="channel-config-form" disabled={saving}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {isEdit ? "Save channel" : "Create channel"}
          </Button>
        </>
      }
    >
      <form id="channel-config-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="text-xs font-medium">Channel type</label>
            <Select
              value={type}
              disabled={isEdit}
              onValueChange={(v) => setType(v as ChannelType)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="telegram">Telegram</SelectItem>
                <SelectItem value="slack">Slack</SelectItem>
                <SelectItem value="discord">Discord</SelectItem>
                <SelectItem value="email">Email (Resend)</SelectItem>
                <SelectItem value="webhook">Generic Webhook</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="ch-name" className="text-xs font-medium">
              Channel name <span className="text-down">*</span>
            </label>
            <Input
              id="ch-name"
              required
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Ops Alerts"
            />
          </div>
        </div>

        {/* Type-specific credentials */}
        {type === "telegram" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="ch-tg-token" className="text-xs font-medium">
                Bot token {!isEdit && <span className="text-down">*</span>}
              </label>
              <Input
                id="ch-tg-token"
                type="password"
                required={!isEdit}
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                placeholder={
                  initial?.secretHints.botToken
                    ? `Saved (${initial.secretHints.botToken}) — leave blank to keep`
                    : "123456:ABC-DEF..."
                }
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="ch-tg-chat" className="text-xs font-medium">
                Chat ID <span className="text-down">*</span>
              </label>
              <Input
                id="ch-tg-chat"
                required
                value={chatId}
                onChange={(e) => setChatId(e.target.value)}
                placeholder="-1001234567890"
              />
            </div>
          </div>
        )}

        {(type === "discord" || type === "slack") && (
          <div className="space-y-1.5">
            <label htmlFor="ch-wh-url" className="text-xs font-medium">
              Incoming webhook URL {!isEdit && <span className="text-down">*</span>}
            </label>
            <Input
              id="ch-wh-url"
              type="password"
              required={!isEdit}
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder={
                initial?.secretHints.webhookUrl
                  ? `Saved (${initial.secretHints.webhookUrl}) — leave blank to keep`
                  : type === "discord"
                    ? "https://discord.com/api/webhooks/..."
                    : "https://hooks.slack.com/services/..."
              }
            />
          </div>
        )}

        {type === "email" && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="ch-resend-key" className="text-xs font-medium">
                Resend API key {!isEdit && <span className="text-down">*</span>}
              </label>
              <Input
                id="ch-resend-key"
                type="password"
                required={!isEdit}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={
                  initial?.secretHints.apiKey
                    ? `Saved (${initial.secretHints.apiKey}) — leave blank to keep`
                    : "re_..."
                }
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="ch-email-from" className="text-xs font-medium">
                  From address <span className="text-down">*</span>
                </label>
                <Input
                  id="ch-email-from"
                  required
                  value={emailFrom}
                  onChange={(e) => setEmailFrom(e.target.value)}
                  placeholder="Pulse <alerts@example.com>"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="ch-email-to" className="text-xs font-medium">
                  Recipients (comma-separated) <span className="text-down">*</span>
                </label>
                <Input
                  id="ch-email-to"
                  required
                  value={emailTo}
                  onChange={(e) => setEmailTo(e.target.value)}
                  placeholder="ops@example.com, team@example.com"
                />
              </div>
            </div>
          </div>
        )}

        {type === "webhook" && (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-[1fr_110px]">
              <div className="space-y-1.5">
                <label htmlFor="ch-gen-url" className="text-xs font-medium">
                  Endpoint URL {!isEdit && <span className="text-down">*</span>}
                </label>
                <Input
                  id="ch-gen-url"
                  type="password"
                  required={!isEdit}
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder={
                    initial?.secretHints.url
                      ? `Saved (${initial.secretHints.url}) — leave blank to keep`
                      : "https://hooks.example.com/alerts"
                  }
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium">Method</label>
                <Select
                  value={webhookMethod}
                  onValueChange={(v) => setWebhookMethod(v as "POST" | "PUT")}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="POST">POST</SelectItem>
                    <SelectItem value="PUT">PUT</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">Custom headers</span>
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
                    placeholder="Value"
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
          </div>
        )}

        {/* Routing filters */}
        <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium">Events to notify</span>
            <div className="flex flex-wrap gap-2">
              {ALL_EVENTS.map((ev) => {
                const active = selectedEvents.includes(ev.id);
                return (
                  <button
                    key={ev.id}
                    type="button"
                    onClick={() => toggleEvent(ev.id)}
                    className={
                      active
                        ? "rounded-full border border-primary bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary"
                        : "rounded-full border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                    }
                  >
                    {ev.label}
                  </button>
                );
              })}
            </div>
          </div>

          {groups.length > 0 && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium">Filter by groups (leave empty for all)</span>
              <div className="flex flex-wrap gap-2">
                {groups.map((g) => {
                  const active = selectedGroups.includes(g.id);
                  return (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => toggleGroup(g.id)}
                      className={
                        active
                          ? "rounded-full border border-primary bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary"
                          : "rounded-full border border-border bg-background px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                      }
                    >
                      {g.icon ? `${g.icon} ${g.name}` : g.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="ch-min-down" className="text-xs font-medium">
                Flap suppression (min down minutes)
              </label>
              <Input
                id="ch-min-down"
                type="number"
                min={0}
                max={1440}
                value={minDownMinutes}
                onChange={(e) => setMinDownMinutes(e.target.value)}
                placeholder="0 (immediate)"
              />
            </div>

            <div className="flex items-end pb-1">
              <label className="flex cursor-pointer items-center gap-2 text-xs">
                <Switch checked={enabled} onCheckedChange={setEnabled} />
                <span className="font-medium">Channel enabled</span>
              </label>
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-down/40 bg-down-soft px-3.5 py-2.5 text-xs text-down">
            {error}
          </div>
        )}
      </form>
    </Dialog>
  );
}
