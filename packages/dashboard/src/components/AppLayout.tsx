import { useState } from "react";
import { NavLink, Outlet, useOutletContext } from "react-router-dom";
import {
  LayoutDashboard,
  ListChecks,
  AlertOctagon,
  Globe,
  Settings,
  Search,
  Menu,
  X,
  ExternalLink,
  LogOut,
  LogIn,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { LangToggle } from "@/components/ui/lang-toggle";
import { Badge } from "@/components/ui/badge";
import { useAuth, roleLabel } from "@/lib/auth";
import { useSummary } from "@/lib/data";
import { useLang, tr } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface NavItem {
  to: string;
  vi: string;
  en: string;
  icon: typeof LayoutDashboard;
  end?: boolean;
}

const NAV: NavItem[] = [
  { to: "/", vi: "Tổng quan", en: "Overview", icon: LayoutDashboard, end: true },
  { to: "/sites", vi: "Trang giám sát", en: "Sites", icon: ListChecks },
  { to: "/incidents", vi: "Sự cố", en: "Incidents", icon: AlertOctagon },
  { to: "/status", vi: "Trang trạng thái", en: "Status page", icon: Globe },
  { to: "/settings", vi: "Cài đặt", en: "Settings", icon: Settings },
];

/** Shared layout context — exposes the global search query to child routes. */
export interface LayoutContext {
  search: string;
}

export function useLayoutSearch(): string {
  return useOutletContext<LayoutContext>().search;
}

function NavItems({ onNavigate }: { onNavigate?: () => void }) {
  const { authenticated } = useAuth();
  const [lang] = useLang();
  // Settings is login-only; hide it from anonymous (public-dashboard) viewers.
  const items = NAV.filter((n) => authenticated || n.to !== "/settings");
  return (
    <nav className="flex flex-col gap-1">
      {items.map(({ to, vi, en, icon: Icon, end }) => (
        <NavLink
          key={to}
          to={to}
          end={end}
          onClick={onNavigate}
          className={({ isActive }) =>
            cn(
              "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
              isActive
                ? "bg-primary/10 text-primary"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )
          }
        >
          <Icon className="size-4" />
          {tr(lang, vi, en)}
          {to === "/status" && <ExternalLink className="ml-auto size-3.5 opacity-60" />}
        </NavLink>
      ))}
    </nav>
  );
}

function UserChip() {
  const auth = useAuth();
  const [lang] = useLang();
  // Dedicated public demo — link out to CyberSMA Portal instead of a login wall.
  if (auth.demoMode) {
    return (
      <a
        href="https://cybersma.org/portal.html?deploy=website-monitoring"
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-2.5 rounded-lg border border-primary/30 bg-primary/5 px-2.5 py-2 text-sm font-medium text-foreground transition-colors hover:bg-primary/10"
      >
        <div className="flex size-8 items-center justify-center rounded-full bg-primary/15 text-primary">
          <ExternalLink className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium">{tr(lang, "Bản demo công khai", "Public demo")}</p>
          <p className="truncate text-[10px] text-primary">{tr(lang, "Triển khai miễn phí →", "Deploy your own →")}</p>
        </div>
      </a>
    );
  }
  // Anonymous viewer on a public dashboard — offer an admin sign-in entry point.
  if (!auth.authenticated) {
    return (
      <NavLink
        to="/settings"
        className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-2.5 py-2 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <div className="flex size-8 items-center justify-center rounded-full bg-primary/10 text-primary">
          <LogIn className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium">Public demo</p>
          <p className="truncate text-[10px] text-muted-foreground">Admin sign in →</p>
        </div>
      </NavLink>
    );
  }
  const label = auth.label ?? "Signed-in user";
  const initial = (label[0] ?? "P").toUpperCase();
  return (
    <div className="flex items-center gap-2.5 rounded-lg border border-border bg-card px-2.5 py-2">
      <div className="flex size-8 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">
        {initial}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">{label}</p>
        {auth.role && (
          <Badge variant="muted" className="mt-0.5 px-1.5 py-0 text-[10px]">
            {roleLabel(auth.role, lang)}
          </Badge>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
        onClick={() => void auth.logout()}
        aria-label="Log out"
        title="Log out"
      >
        <LogOut className="size-4" />
      </Button>
    </div>
  );
}

/** Admin app shell: fixed left sidebar + sticky topbar with global search. */
export function AppLayout() {
  const [search, setSearch] = useState("");
  const [mobileOpen, setMobileOpen] = useState(false);
  const auth = useAuth();
  const [lang] = useLang();
  const { data: summary } = useSummary();
  const brandName = summary?.brand?.name;

  return (
    <div className="flex min-h-full bg-background">
      {/* Sidebar (desktop) */}
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-border bg-card/40 p-4 lg:flex">
        <div className="px-2 pb-6 pt-1">
          <Logo name={brandName} />
        </div>
        <NavItems />
        <div className="mt-auto">
          <UserChip />
        </div>
      </aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 bg-background/70 backdrop-blur-sm"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="absolute left-0 top-0 flex h-full w-64 flex-col border-r border-border bg-card p-4 shadow-xl animate-in slide-in-from-left">
            <div className="flex items-center justify-between px-2 pb-6 pt-1">
              <Logo name={brandName} />
              <Button variant="ghost" size="icon" onClick={() => setMobileOpen(false)}>
                <X className="size-4" />
              </Button>
            </div>
            <NavItems onNavigate={() => setMobileOpen(false)} />
            <div className="mt-auto">
              <UserChip />
            </div>
          </aside>
        </div>
      )}

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-border bg-background/80 px-4 backdrop-blur-md lg:px-6">
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            onClick={() => setMobileOpen(true)}
            aria-label="Open menu"
          >
            <Menu className="size-5" />
          </Button>
          <div className="relative w-full max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tr(lang, "Tìm trang giám sát…", "Search sites…")}
              className="pl-9"
            />
          </div>
          <div className="ml-auto flex items-center gap-2">
            <LangToggle />
            <ThemeToggle />
          </div>
        </header>

        <main className="flex-1 px-4 py-6 lg:px-6 lg:py-8">
          <div className="mx-auto w-full max-w-7xl animate-fade-in">
            {auth.demoMode && (
              <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/25 bg-primary/5 px-4 py-2.5 text-sm">
                <div className="flex items-center gap-2 text-foreground">
                  <Badge variant="default" className="px-1.5 py-0 text-[10px] uppercase tracking-wide">
                    Demo
                  </Badge>
                  <span className="text-muted-foreground">
                    {tr(
                      lang,
                      "Bảng điều khiển mẫu tương tác chỉ đọc với dữ liệu uptime & SSL 90 ngày.",
                      "Interactive read-only dashboard with sample 90-day uptime & SSL data.",
                    )}
                  </span>
                </div>
                <a
                  href="https://cybersma.org/portal.html?deploy=website-monitoring"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
                >
                  {tr(lang, "Triển khai Pulse miễn phí", "Deploy your own Pulse")} <ExternalLink className="size-3.5" />
                </a>
              </div>
            )}
            <Outlet context={{ search } satisfies LayoutContext} />
          </div>
        </main>
      </div>
    </div>
  );
}
