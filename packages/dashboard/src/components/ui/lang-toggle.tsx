import { useLang, type PulseLang } from "@/lib/i18n";

export function LangToggle() {
  const [lang, setLang] = useLang();
  const next = (value: PulseLang) => {
    if (value !== lang) setLang(value);
  };
  return (
    <div
      className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs font-semibold"
      role="group"
      aria-label={lang === "en" ? "Language" : "Ngôn ngữ"}
    >
      <button
        type="button"
        onClick={() => next("vi")}
        aria-pressed={lang === "vi"}
        className={`rounded px-2 py-1 transition-colors ${
          lang === "vi" ? "bg-background text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"
        }`}
      >
        VI
      </button>
      <button
        type="button"
        onClick={() => next("en")}
        aria-pressed={lang === "en"}
        className={`rounded px-2 py-1 transition-colors ${
          lang === "en" ? "bg-background text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"
        }`}
      >
        EN
      </button>
    </div>
  );
}
