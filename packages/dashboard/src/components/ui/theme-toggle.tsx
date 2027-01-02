import * as React from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";

type Theme = "light" | "dark";

const STORAGE_KEY = "cybersma-pulse-theme";

function readCookieTheme(): Theme | null {
  if (typeof document === "undefined" || !document.cookie) return null;
  const match = document.cookie.match(/(?:^|;\s*)cybersma_theme=(light|dark)/);
  return match ? (match[1] as Theme) : null;
}

function writeCookieTheme(theme: Theme) {
  if (typeof document === "undefined") return;
  let cookie = `cybersma_theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax`;
  if (typeof location !== "undefined") {
    if (location.hostname === "cybersma.org" || location.hostname.endsWith(".cybersma.org")) {
      cookie += "; Domain=.cybersma.org";
    }
    if (location.protocol === "https:") cookie += "; Secure";
  }
  document.cookie = cookie;
}

function getInitialTheme(): Theme {
  if (typeof window === "undefined") return "light";
  const stored = window.localStorage.getItem(STORAGE_KEY) ?? window.localStorage.getItem("pulse-theme");
  if (stored === "light" || stored === "dark") return stored;
  const cookieTheme = readCookieTheme();
  if (cookieTheme) return cookieTheme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Persisted light/dark theme synced to the `.dark` class on <html>. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = React.useState<Theme>(getInitialTheme);

  React.useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    window.localStorage.setItem(STORAGE_KEY, theme);
    writeCookieTheme(theme);
  }, [theme]);

  const toggle = React.useCallback(
    () => setTheme((t) => (t === "dark" ? "light" : "dark")),
    [],
  );

  return [theme, toggle];
}

export function ThemeToggle({ className }: { className?: string }) {
  const [theme, toggle] = useTheme();
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={toggle}
      className={className}
      aria-label="Toggle theme"
      title={theme === "dark" ? "Switch to light" : "Switch to dark"}
    >
      <Sun className="size-4 rotate-0 scale-100 transition-all dark:-rotate-90 dark:scale-0" />
      <Moon className="absolute size-4 rotate-90 scale-0 transition-all dark:rotate-0 dark:scale-100" />
    </Button>
  );
}
