import { useEffect, useState } from "react";

export type PulseLang = "vi" | "en";

const STORAGE_KEY = "cybersma_lang";
const COOKIE_NAME = "cybersma_lang";
const EVENT_NAME = "cybersma:langchange";

function normalize(val: string | null | undefined): PulseLang | null {
  const clean = String(val ?? "").trim().toLowerCase().slice(0, 2);
  return clean === "vi" || clean === "en" ? clean : null;
}

function readCookie(name: string): string {
  if (typeof document === "undefined" || !document.cookie) return "";
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return "";
}

function writeCookie(name: string, value: PulseLang) {
  if (typeof document === "undefined") return;
  let cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax`;
  const host = typeof location !== "undefined" ? location.hostname : "";
  if (host === "cybersma.org" || host.endsWith(".cybersma.org")) {
    cookie += "; Domain=.cybersma.org";
  }
  if (typeof location !== "undefined" && location.protocol === "https:") {
    cookie += "; Secure";
  }
  document.cookie = cookie;
}

export function getLang(): PulseLang {
  try {
    if (typeof location !== "undefined" && location.search) {
      const q = normalize(new URLSearchParams(location.search).get("lang"));
      if (q) return q;
    }
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== "undefined") {
      const stored = normalize(localStorage.getItem(STORAGE_KEY));
      if (stored) return stored;
    }
  } catch {
    // ignore
  }
  return normalize(readCookie(COOKIE_NAME)) ?? "vi";
}

export function setLang(next: PulseLang): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore
  }
  writeCookie(COOKIE_NAME, next);
  if (typeof document !== "undefined") document.documentElement.lang = next;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: { lang: next } }));
  }
}

export function useLang(): [PulseLang, (next: PulseLang) => void] {
  const [lang, setState] = useState<PulseLang>(() => getLang());
  useEffect(() => {
    if (typeof document !== "undefined") document.documentElement.lang = lang;
  }, [lang]);
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ lang?: PulseLang }>).detail;
      const next = normalize(detail?.lang) ?? getLang();
      setState(next);
    };
    window.addEventListener(EVENT_NAME, handler);
    return () => window.removeEventListener(EVENT_NAME, handler);
  }, []);
  return [lang, (next: PulseLang) => { setState(next); setLang(next); }];
}

export function tr(lang: PulseLang, vi: string, en: string): string {
  return lang === "en" ? en : vi;
}
