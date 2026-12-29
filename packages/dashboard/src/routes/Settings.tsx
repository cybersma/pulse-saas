import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Palette,
  Shield,
  Bell,
  Send,
  Mail,
  MessageSquare,
  Webhook,
  FolderKanban,
  Sliders,
  Plus,
  Pencil,
  Trash2,
  Loader2,
  Save,
  Info,
  Server,
  RotateCw,
} from "lucide-react";
import {
  slugify,
  type AgentCreateResponse,
  type AgentRecord,
  type ChannelRecord,
  type ChannelType,
  type GroupConfig,
  type Role,
  type WorkspaceSettings,
} from "@blip/shared";
import { useSummary } from "@/lib/data";
import {
  createAgent,
  deleteAgent,
  deleteChannel,
  rotateAgentToken,
  saveWorkspaceSettings,
  testChannel,
  updateAgent,
  useAgents,
  useChannels,
  useWorkspaceSettings,
} from "@/lib/api";
import { useBrand } from "@/components/BrandProvider";
import { PageHeader } from "@/components/PageHeader";
import { AgentInstallDialog } from "@/components/AgentInstallDialog";
import { ChannelFormDialog } from "@/components/ChannelFormDialog";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { relativeTime } from "@/lib/format";
import { useToast } from "@/components/ToastProvider";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth, ROLE_LABEL, ROLE_DESCRIPTION } from "@/lib/auth";
import { cn } from "@/lib/utils";

const ROLES: Role[] = ["SUPER_ADMIN", "ADMIN", "CLIENT", "VIEWER"];

const CHANNEL_ICON: Record<ChannelType, typeof Send> = {
  telegram: Send,
  email: Mail,
  discord: MessageSquare,
  slack: MessageSquare,
  webhook: Webhook,
};

const CHANNEL_LABEL: Record<ChannelType, string> = {
  telegram: "Telegram",
  email: "Email (Resend)",
  discord: "Discord",
  slack: "Slack",
  webhook: "Webhook",
};

export default function Settings() {
  const { data: summary, reload: reloadSummary } = useSummary();
  const auth = useAuth();
  const { toast } = useToast();
  const { data: settings, loading: settingsLoading, setData: setSettingsData } =
    useWorkspaceSettings(auth.authenticated);
  const {
    data: channels,
    loading: channelsLoading,
    reload: reloadChannels,
  } = useChannels(auth.canManageConfig);
  const {
    data: agentsRes,
    loading: agentsLoading,
    reload: reloadAgents,
  } = useAgents(auth.canManageConfig);

  useBrand(settings?.brand ?? summary?.brand);

  // Branding & Access form state
  const [brandName, setBrandName] = useState("");
  const [tagline, setTagline] = useState("");
  const [primaryColor, setPrimaryColor] = useState("#1a73e8");
  const [logoUrl, setLogoUrl] = useState("");
  const [website, setWebsite] = useState("");
  const [supportUrl, setSupportUrl] = useState("");
  const [publicStatusPage, setPublicStatusPage] = useState(true);
  const [publicDashboard, setPublicDashboard] = useState(false);

  // Groups form state
  const [groups, setGroups] = useState<GroupConfig[]>([]);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupIcon, setNewGroupIcon] = useState("");
  const [newGroupDesc, setNewGroupDesc] = useState("");

  // Defaults form state
  const [timeoutMs, setTimeoutMs] = useState("10000");
  const [retries, setRetries] = useState("2");
  const [degradedThresholdMs, setDegradedThresholdMs] = useState("2000");
  const [sslWarnDays, setSslWarnDays] = useState("30");
  const [domainWarnDays, setDomainWarnDays] = useState("30, 15, 7");

  // Save & modal state
  const [saving, setSaving] = useState(false);
  const [channelDialogOpen, setChannelDialogOpen] = useState(false);
  const [editingChannel, setEditingChannel] = useState<ChannelRecord | null>(null);
  const [deleteChannelTarget, setDeleteChannelTarget] = useState<ChannelRecord | null>(null);
  const [deletingChannel, setDeletingChannel] = useState(false);
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);

  // Local Agents state
  const [newAgentName, setNewAgentName] = useState("");
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [agentInstallPayload, setAgentInstallPayload] = useState<AgentCreateResponse | null>(null);
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [deleteAgentTarget, setDeleteAgentTarget] = useState<AgentRecord | null>(null);
  const [deletingAgent, setDeletingAgent] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setBrandName(settings.brand.name ?? "");
    setTagline(settings.brand.tagline ?? "");
    setPrimaryColor(settings.brand.primaryColor ?? "#1a73e8");
    setLogoUrl(settings.brand.logoUrl ?? "");
    setWebsite(settings.brand.website ?? "");
    setSupportUrl(settings.brand.supportUrl ?? "");
    setPublicStatusPage(settings.access.publicStatusPage);
    setPublicDashboard(settings.access.publicDashboard);
    setGroups(settings.groups ?? []);
    setTimeoutMs(String(settings.defaults.timeoutMs ?? 10000));
    setRetries(String(settings.defaults.retries ?? 2));
    setDegradedThresholdMs(String(settings.defaults.degradedThresholdMs ?? 2000));
    setSslWarnDays(String(settings.defaults.sslWarnDays ?? 30));
    setDomainWarnDays((settings.defaults.domainWarnDays ?? [30, 15, 7]).join(", "));
  }, [settings]);

  const scopeSummary = useMemo(() => {
    const scope = auth.scope;
    if (scope == null || scope === "all") return "all sites and groups";
    const parts: string[] = [];
    if (scope.groups.length > 0) {
      parts.push(
        `${scope.groups.length} group${scope.groups.length === 1 ? "" : "s"} (${scope.groups.join(", ")})`,
      );
    }
    if (scope.sites.length > 0) {
      parts.push(
        `${scope.sites.length} site${scope.sites.length === 1 ? "" : "s"} (${scope.sites.join(", ")})`,
      );
    }
    return parts.length > 0 ? parts.join(" + ") : "no sites";
  }, [auth.scope]);

  function buildWorkspaceSettingsPayload(nextGroups: GroupConfig[] = groups): WorkspaceSettings {
    const parsedDomainWarn = domainWarnDays
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    return {
      brand: {
        ...(brandName.trim() ? { name: brandName.trim() } : {}),
        ...(tagline.trim() ? { tagline: tagline.trim() } : {}),
        ...(primaryColor.trim() ? { primaryColor: primaryColor.trim() } : {}),
        ...(logoUrl.trim() ? { logoUrl: logoUrl.trim() } : {}),
        ...(website.trim() ? { website: website.trim() } : {}),
        ...(supportUrl.trim() ? { supportUrl: supportUrl.trim() } : {}),
      },
      defaults: {
        timeoutMs: Number(timeoutMs) || 10000,
        retries: Number(retries) || 0,
        degradedThresholdMs: Number(degradedThresholdMs) || 0,
        sslWarnDays: Number(sslWarnDays) || 30,
        domainWarnDays: parsedDomainWarn.length > 0 ? parsedDomainWarn : [30, 15, 7],
      },
      groups: nextGroups,
      access: {
        publicStatusPage,
        publicDashboard,
      },
    };
  }

  async function persistSettings(nextGroups: GroupConfig[] = groups, successMessage = "Settings saved") {
    setSaving(true);
    try {
      const saved = await saveWorkspaceSettings(buildWorkspaceSettingsPayload(nextGroups));
      setSettingsData(saved);
      reloadSummary();
      toast({ tone: "success", title: successMessage });
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not save settings",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSaving(false);
    }
  }

  function handleAddGroup(e: FormEvent) {
    e.preventDefault();
    const trimmed = newGroupName.trim();
    if (!trimmed) return;
    const baseId = slugify(trimmed);
    const existing = new Set(groups.map((g) => g.id));
    let id = baseId;
    let i = 2;
    while (existing.has(id)) {
      id = `${baseId}-${i++}`;
    }
    const next: GroupConfig[] = [
      ...groups,
      {
        id,
        name: trimmed,
        ...(newGroupIcon.trim() ? { icon: newGroupIcon.trim() } : {}),
        ...(newGroupDesc.trim() ? { description: newGroupDesc.trim() } : {}),
      },
    ];
    setGroups(next);
    setNewGroupName("");
    setNewGroupIcon("");
    setNewGroupDesc("");
    void persistSettings(next, `Added group "${trimmed}"`);
  }

  function handleDeleteGroup(id: string) {
    const target = groups.find((g) => g.id === id);
    const next = groups.filter((g) => g.id !== id);
    setGroups(next);
    void persistSettings(next, `Removed group "${target?.name ?? id}"`);
  }

  async function handleTestChannel(channel: ChannelRecord) {
    setTestingChannelId(channel.id);
    try {
      const res = await testChannel(channel.id);
      if (res.ok) {
        toast({
          tone: "success",
          title: `Test alert sent to "${channel.name}"`,
        });
      } else {
        toast({
          tone: "error",
          title: `Failed to test "${channel.name}"`,
          description: res.error,
        });
      }
    } catch (err) {
      toast({
        tone: "error",
        title: `Failed to test "${channel.name}"`,
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setTestingChannelId(null);
    }
  }

  async function handleConfirmDeleteChannel() {
    if (!deleteChannelTarget) return;
    setDeletingChannel(true);
    try {
      await deleteChannel(deleteChannelTarget.id);
      toast({ tone: "success", title: `Deleted channel "${deleteChannelTarget.name}"` });
      setDeleteChannelTarget(null);
      reloadChannels();
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not delete channel",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setDeletingChannel(false);
    }
  }

  async function handleCreateAgent(e: FormEvent) {
    e.preventDefault();
    const trimmed = newAgentName.trim();
    if (!trimmed) return;
    setCreatingAgent(true);
    try {
      const created = await createAgent(trimmed);
      setNewAgentName("");
      setAgentInstallPayload(created);
      reloadAgents();
      toast({ tone: "success", title: `Created agent "${created.agent.name}"` });
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not create agent",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setCreatingAgent(false);
    }
  }

  async function handleToggleAgent(agent: AgentRecord, enabled: boolean) {
    setBusyAgentId(agent.id);
    try {
      await updateAgent(agent.id, { enabled });
      reloadAgents();
      toast({
        tone: "info",
        title: enabled ? `Enabled "${agent.name}"` : `Disabled "${agent.name}"`,
      });
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not update agent",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setBusyAgentId(null);
    }
  }

  async function handleRotateAgent(agent: AgentRecord) {
    setBusyAgentId(agent.id);
    try {
      const rotated = await rotateAgentToken(agent.id);
      setAgentInstallPayload(rotated);
      reloadAgents();
      toast({ tone: "success", title: `Rotated token for "${agent.name}"` });
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not rotate token",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setBusyAgentId(null);
    }
  }

  async function handleConfirmDeleteAgent() {
    if (!deleteAgentTarget) return;
    setDeletingAgent(true);
    try {
      await deleteAgent(deleteAgentTarget.id);
      toast({ tone: "success", title: `Deleted agent "${deleteAgentTarget.name}"` });
      setDeleteAgentTarget(null);
      reloadAgents();
    } catch (err) {
      toast({
        tone: "error",
        title: "Could not delete agent",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setDeletingAgent(false);
    }
  }

  const agents = agentsRes?.agents ?? [];
  const agentQuota = agentsRes?.quota;
  const agentLimitReached =
    agentQuota != null && agentQuota.limit !== null && agentQuota.used >= agentQuota.limit;
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  return (
    <div>
      <PageHeader
        title="Settings"
        description="Configure branding, service groups, alert channels, and check defaults for this workspace."
      />

      {!auth.canManageConfig && (
        <div className="mb-6 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          <Info className="-mt-0.5 mr-1.5 inline size-4" />
          You have read-only access ({auth.role ? ROLE_LABEL[auth.role] : "Viewer"}). Workspace
          admins can modify branding, groups, monitors, and alert channels here.
        </div>
      )}

      <Tabs defaultValue="general" className="space-y-6">
        <TabsList className="flex flex-wrap">
          <TabsTrigger value="general" className="gap-1.5">
            <Palette className="size-3.5" />
            General &amp; Branding
          </TabsTrigger>
          <TabsTrigger value="groups" className="gap-1.5">
            <FolderKanban className="size-3.5" />
            Groups
            {groups.length > 0 && (
              <span className="ml-1 rounded-full bg-muted px-1.5 text-[10px]">{groups.length}</span>
            )}
          </TabsTrigger>
          <TabsTrigger value="channels" className="gap-1.5">
            <Bell className="size-3.5" />
            Notifications
            {channels.length > 0 && (
              <span className="ml-1 rounded-full bg-muted px-1.5 text-[10px]">
                {channels.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger value="defaults" className="gap-1.5">
            <Sliders className="size-3.5" />
            Defaults &amp; Access
          </TabsTrigger>
          {auth.canManageConfig && (
            <TabsTrigger value="agents" className="gap-1.5">
              <Server className="size-3.5" />
              Local Agents
              {agents.length > 0 && (
                <span className="ml-1 rounded-full bg-muted px-1.5 text-[10px]">
                  {agents.length}
                </span>
              )}
            </TabsTrigger>
          )}
        </TabsList>

        {/* Tab 1: General & Branding */}
        <TabsContent value="general">
          <Card>
            <CardHeader>
              <CardTitle>Branding &amp; public visibility</CardTitle>
              <CardDescription>
                Customize how your dashboard and public status page appear to customers.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {settingsLoading ? (
                <Skeleton className="h-56 w-full" />
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void persistSettings(groups, "Branding settings saved");
                  }}
                  className="space-y-4"
                >
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label htmlFor="s-brand-name" className="text-xs font-medium">
                        Display name
                      </label>
                      <Input
                        id="s-brand-name"
                        disabled={!auth.canManageConfig}
                        value={brandName}
                        onChange={(e) => setBrandName(e.target.value)}
                        placeholder="CyberSMA Pulse"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="s-brand-color" className="text-xs font-medium">
                        Accent color (hex)
                      </label>
                      <div className="flex items-center gap-2">
                        <input
                          type="color"
                          disabled={!auth.canManageConfig}
                          value={/^#[0-9a-fA-F]{6}$/.test(primaryColor) ? primaryColor : "#1a73e8"}
                          onChange={(e) => setPrimaryColor(e.target.value)}
                          className="h-9 w-11 cursor-pointer rounded-lg border border-input bg-background p-1 disabled:opacity-50"
                          aria-label="Pick accent color"
                        />
                        <Input
                          id="s-brand-color"
                          disabled={!auth.canManageConfig}
                          value={primaryColor}
                          onChange={(e) => setPrimaryColor(e.target.value)}
                          placeholder="#1a73e8"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="s-brand-tagline" className="text-xs font-medium">
                      Status page tagline
                    </label>
                    <Input
                      id="s-brand-tagline"
                      disabled={!auth.canManageConfig}
                      value={tagline}
                      onChange={(e) => setTagline(e.target.value)}
                      placeholder="Real-time status for all our services."
                    />
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <label htmlFor="s-brand-website" className="text-xs font-medium">
                        Website URL
                      </label>
                      <Input
                        id="s-brand-website"
                        disabled={!auth.canManageConfig}
                        value={website}
                        onChange={(e) => setWebsite(e.target.value)}
                        placeholder="https://example.com"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="s-brand-support" className="text-xs font-medium">
                        Support URL
                      </label>
                      <Input
                        id="s-brand-support"
                        disabled={!auth.canManageConfig}
                        value={supportUrl}
                        onChange={(e) => setSupportUrl(e.target.value)}
                        placeholder="https://support.example.com"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="s-brand-logo" className="text-xs font-medium">
                        Logo URL
                      </label>
                      <Input
                        id="s-brand-logo"
                        disabled={!auth.canManageConfig}
                        value={logoUrl}
                        onChange={(e) => setLogoUrl(e.target.value)}
                        placeholder="https://example.com/logo.svg"
                      />
                    </div>
                  </div>

                  <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-2">
                    <label className="flex cursor-pointer items-center justify-between gap-3 text-xs">
                      <div>
                        <p className="font-medium">Public status page</p>
                        <p className="text-muted-foreground">
                          Allow anonymous visitors to view <code className="text-[11px]">/status</code>.
                        </p>
                      </div>
                      <Switch
                        checked={publicStatusPage}
                        disabled={!auth.canManageConfig}
                        onCheckedChange={setPublicStatusPage}
                      />
                    </label>
                    <label className="flex cursor-pointer items-center justify-between gap-3 text-xs">
                      <div>
                        <p className="font-medium">Public read-only dashboard</p>
                        <p className="text-muted-foreground">
                          Allow anonymous read-only access to public monitors.
                        </p>
                      </div>
                      <Switch
                        checked={publicDashboard}
                        disabled={!auth.canManageConfig}
                        onCheckedChange={setPublicDashboard}
                      />
                    </label>
                  </div>

                  {auth.canManageConfig && (
                    <div className="flex justify-end">
                      <Button type="submit" disabled={saving}>
                        {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
                        Save changes
                      </Button>
                    </div>
                  )}
                </form>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 2: Groups */}
        <TabsContent value="groups" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Service groups</CardTitle>
              <CardDescription>
                Organize monitors by product, client, or region for filtering, status page sections, and alert routing.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {auth.canManageConfig && (
                <form
                  onSubmit={handleAddGroup}
                  className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-[1fr_90px_1.5fr_auto]"
                >
                  <Input
                    required
                    value={newGroupName}
                    onChange={(e) => setNewGroupName(e.target.value)}
                    placeholder="Group name (e.g. Core APIs)"
                  />
                  <Input
                    value={newGroupIcon}
                    onChange={(e) => setNewGroupIcon(e.target.value)}
                    placeholder="Tag/Icon"
                    maxLength={12}
                  />
                  <Input
                    value={newGroupDesc}
                    onChange={(e) => setNewGroupDesc(e.target.value)}
                    placeholder="Short description (optional)"
                  />
                  <Button type="submit" disabled={saving || !newGroupName.trim()}>
                    <Plus className="size-4" />
                    Add group
                  </Button>
                </form>
              )}

              {groups.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  No groups created yet. Add a group above to organize your monitors.
                </p>
              ) : (
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {groups.map((g) => (
                    <li key={g.id} className="flex items-center justify-between gap-4 px-4 py-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          {g.icon && <span>{g.icon}</span>}
                          <span className="font-medium">{g.name}</span>
                          <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {g.id}
                          </code>
                        </div>
                        {g.description && (
                          <p className="mt-0.5 text-xs text-muted-foreground">{g.description}</p>
                        )}
                      </div>
                      {auth.canManageConfig && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 text-muted-foreground hover:text-down"
                          disabled={saving}
                          onClick={() => handleDeleteGroup(g.id)}
                          aria-label={`Delete group ${g.name}`}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 3: Notification Channels */}
        <TabsContent value="channels">
          <Card>
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
              <div>
                <CardTitle>Notification channels</CardTitle>
                <CardDescription className="mt-1">
                  Send alerts to Telegram, Slack, Discord, Email (Resend), or custom webhooks. Credentials are encrypted in D1.
                </CardDescription>
              </div>
              {auth.canManageConfig && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    setEditingChannel(null);
                    setChannelDialogOpen(true);
                  }}
                >
                  <Plus className="size-4" />
                  Add channel
                </Button>
              )}
            </CardHeader>
            <CardContent>
              {!auth.canManageConfig ? (
                <p className="text-sm text-muted-foreground">
                  Only workspace admins can view and manage alert channel configurations.
                </p>
              ) : channelsLoading ? (
                <Skeleton className="h-32 w-full" />
              ) : channels.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border py-10 text-center">
                  <p className="text-sm font-medium">No notification channels configured</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Add Telegram, Slack, Discord, Email, or Webhook to receive instant outage alerts.
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    className="mt-4"
                    onClick={() => {
                      setEditingChannel(null);
                      setChannelDialogOpen(true);
                    }}
                  >
                    <Plus className="size-4" />
                    Add first channel
                  </Button>
                </div>
              ) : (
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {channels.map((ch) => {
                    const Icon = CHANNEL_ICON[ch.type];
                    const secretHint =
                      ch.secretHints.botToken ??
                      ch.secretHints.apiKey ??
                      ch.secretHints.webhookUrl ??
                      ch.secretHints.url;
                    const isTesting = testingChannelId === ch.id;
                    return (
                      <li
                        key={ch.id}
                        className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Icon className="size-4 text-muted-foreground" />
                            <span className="font-medium">{ch.name}</span>
                            <Badge variant="secondary" className="text-[11px]">
                              {CHANNEL_LABEL[ch.type]}
                            </Badge>
                            {!ch.enabled && (
                              <Badge variant="muted" className="text-[11px]">
                                Disabled
                              </Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                            {ch.settings.chatId && <span>Chat: {ch.settings.chatId}</span>}
                            {ch.settings.to && ch.settings.to.length > 0 && (
                              <span>To: {ch.settings.to.join(", ")}</span>
                            )}
                            {secretHint && <span>Credential: {secretHint}</span>}
                            <span>
                              Events: {ch.events?.length ? ch.events.join(", ") : "all"}
                            </span>
                            {ch.minDownMinutes ? (
                              <span>Delay: {ch.minDownMinutes}m</span>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isTesting}
                            onClick={() => void handleTestChannel(ch)}
                          >
                            {isTesting ? (
                              <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                              <Send className="size-3.5" />
                            )}
                            Test
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            onClick={() => {
                              setEditingChannel(ch);
                              setChannelDialogOpen(true);
                            }}
                            aria-label={`Edit ${ch.name}`}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8 text-muted-foreground hover:text-down"
                            onClick={() => setDeleteChannelTarget(ch)}
                            aria-label={`Delete ${ch.name}`}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 4: Defaults & Access */}
        <TabsContent value="defaults" className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>Default check thresholds</CardTitle>
              <CardDescription>
                Applied to every monitor unless overridden in that monitor&apos;s advanced settings.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {settingsLoading ? (
                <Skeleton className="h-36 w-full" />
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void persistSettings(groups, "Default thresholds saved");
                  }}
                  className="space-y-4"
                >
                  <div className="grid gap-4 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <label htmlFor="d-timeout" className="text-xs font-medium">
                        Timeout (ms)
                      </label>
                      <Input
                        id="d-timeout"
                        type="number"
                        min={1000}
                        max={30000}
                        disabled={!auth.canManageConfig}
                        value={timeoutMs}
                        onChange={(e) => setTimeoutMs(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="d-retries" className="text-xs font-medium">
                        Retries before down
                      </label>
                      <Input
                        id="d-retries"
                        type="number"
                        min={0}
                        max={5}
                        disabled={!auth.canManageConfig}
                        value={retries}
                        onChange={(e) => setRetries(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="d-degraded" className="text-xs font-medium">
                        Degraded threshold (ms)
                      </label>
                      <Input
                        id="d-degraded"
                        type="number"
                        min={0}
                        max={60000}
                        disabled={!auth.canManageConfig}
                        value={degradedThresholdMs}
                        onChange={(e) => setDegradedThresholdMs(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label htmlFor="d-ssl-warn" className="text-xs font-medium">
                        SSL certificate warning window (days)
                      </label>
                      <Input
                        id="d-ssl-warn"
                        type="number"
                        min={1}
                        max={365}
                        disabled={!auth.canManageConfig}
                        value={sslWarnDays}
                        onChange={(e) => setSslWarnDays(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="d-dom-warn" className="text-xs font-medium">
                        Domain expiry warning windows (days, comma-separated)
                      </label>
                      <Input
                        id="d-dom-warn"
                        disabled={!auth.canManageConfig}
                        value={domainWarnDays}
                        onChange={(e) => setDomainWarnDays(e.target.value)}
                        placeholder="30, 15, 7"
                      />
                    </div>
                  </div>

                  {auth.canManageConfig && (
                    <div className="flex justify-end">
                      <Button type="submit" disabled={saving}>
                        {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
                        Save defaults
                      </Button>
                    </div>
                  )}
                </form>
              )}
            </CardContent>
          </Card>

          {/* Roles overview */}
          <Card>
            <CardHeader className="flex-row items-center gap-2 space-y-0">
              <Shield className="size-4 text-muted-foreground" />
              <CardTitle>Roles &amp; access</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <CardDescription>
                Signed in as{" "}
                <span className="font-medium text-foreground">{auth.label ?? "a user"}</span>
                {auth.role && (
                  <>
                    {" "}
                    with the{" "}
                    <span className="font-medium text-foreground">{ROLE_LABEL[auth.role]}</span> role
                  </>
                )}
                . Scope: <span className="font-medium text-foreground">{scopeSummary}</span>.
                Access is verified by CyberSMA workspace SSO and enforced server-side in the Worker.
              </CardDescription>
              <ul className="grid gap-3 sm:grid-cols-2">
                {ROLES.map((r) => (
                  <li
                    key={r}
                    className={cn(
                      "rounded-lg border border-border p-3",
                      r === auth.role && "border-primary/40 bg-primary/5",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{ROLE_LABEL[r]}</span>
                      {r === auth.role && (
                        <Badge variant="default" className="px-1.5 py-0 text-[10px]">
                          You
                        </Badge>
                      )}
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">{ROLE_DESCRIPTION[r]}</p>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 5: Local Agents (Windows Server & Linux LAN probe runners) */}
        {auth.canManageConfig && (
          <TabsContent value="agents" className="space-y-6">
            <Card>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
                <div>
                  <CardTitle>Local Agents (Private LAN)</CardTitle>
                  <CardDescription>
                    Lightweight outbound-only service for Windows Server and Linux to monitor
                    internal HTTP, TCP, SSL, and ICMP Ping targets with no open firewall ports.
                  </CardDescription>
                </div>
                {agentQuota && agentQuota.limit !== null && (
                  <Badge variant="secondary" className="py-1 text-xs tabular-nums">
                    {agentQuota.used} / {agentQuota.limit} agents
                  </Badge>
                )}
              </CardHeader>
              <CardContent className="space-y-5">
                <form
                  onSubmit={(e) => void handleCreateAgent(e)}
                  className="flex flex-col gap-2 sm:flex-row sm:items-end"
                >
                  <div className="flex-1 space-y-1.5">
                    <label htmlFor="new-agent-name" className="text-xs font-medium">
                      Agent name
                    </label>
                    <Input
                      id="new-agent-name"
                      value={newAgentName}
                      onChange={(e) => setNewAgentName(e.target.value)}
                      placeholder="e.g. HQ Windows Server or Branch Linux Box"
                      maxLength={80}
                      disabled={agentLimitReached || creatingAgent}
                    />
                  </div>
                  <Button
                    type="submit"
                    disabled={agentLimitReached || creatingAgent || !newAgentName.trim()}
                  >
                    {creatingAgent ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Plus className="size-4" />
                    )}
                    Add Local Agent
                  </Button>
                </form>

                {agentsLoading ? (
                  <Skeleton className="h-28 w-full" />
                ) : agents.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
                    No local agents yet. Create one above to get a 1-line Windows PowerShell,
                    silent MSI, or Linux systemd install command.
                  </div>
                ) : (
                  <div className="divide-y divide-border rounded-lg border border-border">
                    {agents.map((agent) => {
                      const busy = busyAgentId === agent.id;
                      const statusLabel = !agent.enabled
                        ? "Disabled"
                        : agent.online
                          ? "Online"
                          : agent.lastSeenAt
                            ? "Offline"
                            : "Pending";
                      const badgeTone = !agent.enabled
                        ? "bg-muted text-muted-foreground"
                        : agent.online
                          ? "bg-up-soft text-up"
                          : agent.lastSeenAt
                            ? "bg-degraded-soft text-degraded"
                            : "bg-muted text-muted-foreground";
                      return (
                        <div
                          key={agent.id}
                          className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate font-medium">{agent.name}</span>
                              <span
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[11px] font-medium",
                                  badgeTone,
                                )}
                              >
                                {statusLabel}
                              </span>
                              <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                                {agent.tokenPrefix}
                              </code>
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {agent.hostname ? `${agent.hostname} · ` : ""}
                              {agent.os ? `${agent.os} · ` : ""}
                              {agent.version ? `v${agent.version} · ` : ""}
                              {agent.monitorCount} assigned monitor
                              {agent.monitorCount === 1 ? "" : "s"} ·{" "}
                              {agent.lastSeenAt
                                ? `Last seen ${relativeTime(agent.lastSeenAt)}`
                                : "Waiting for first heartbeat"}
                            </p>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <Switch
                              checked={agent.enabled}
                              disabled={busy}
                              onCheckedChange={(v) => void handleToggleAgent(agent, v)}
                              aria-label={`Toggle ${agent.name}`}
                            />
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() => void handleRotateAgent(agent)}
                              title="Generate a new token and install commands"
                            >
                              {busy ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : (
                                <RotateCw className="size-3.5" />
                              )}
                              Rotate token
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              disabled={busy}
                              className="text-muted-foreground hover:text-down"
                              onClick={() => setDeleteAgentTarget(agent)}
                              aria-label={`Delete ${agent.name}`}
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {origin && (
                  <div className="rounded-lg border border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                    <p className="mb-1.5 font-medium text-foreground">
                      Installer script URLs for this workspace
                    </p>
                    <div className="space-y-1 font-mono text-[11px]">
                      <p>Windows PowerShell: {origin}/agent/install.ps1</p>
                      <p>Linux (systemd): {origin}/agent/install.sh</p>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        )}
      </Tabs>

      {auth.canManageConfig && (
        <>
          <AgentInstallDialog
            open={agentInstallPayload !== null}
            onClose={() => setAgentInstallPayload(null)}
            payload={agentInstallPayload}
          />
          <ChannelFormDialog
            open={channelDialogOpen}
            onClose={() => setChannelDialogOpen(false)}
            initial={editingChannel}
            groups={groups}
            onSaved={reloadChannels}
          />
          <ConfirmDialog
            open={deleteChannelTarget !== null}
            onClose={() => setDeleteChannelTarget(null)}
            onConfirm={() => void handleConfirmDeleteChannel()}
            title={`Delete channel "${deleteChannelTarget?.name ?? ""}"?`}
            description="Alerts will no longer be delivered through this channel. Stored credentials will be permanently removed."
            confirmLabel="Delete channel"
            destructive
            busy={deletingChannel}
          />
          <ConfirmDialog
            open={deleteAgentTarget !== null}
            onClose={() => setDeleteAgentTarget(null)}
            onConfirm={() => void handleConfirmDeleteAgent()}
            title={`Delete Local Agent "${deleteAgentTarget?.name ?? ""}"?`}
            description="Its token will immediately stop working. Any monitors assigned exclusively to this agent will stop receiving reports until reassigned."
            confirmLabel="Delete agent"
            destructive
            busy={deletingAgent}
          />
        </>
      )}
    </div>
  );
}
