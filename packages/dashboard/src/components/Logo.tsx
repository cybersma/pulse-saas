import { cn } from "@/lib/utils";

interface LogoProps {
  className?: string;
  /** Optional brand logo URL; falls back to the built-in heartbeat mark. */
  logoUrl?: string;
  name?: string;
}

/** CyberSMA Pulse mark + wordmark. Uses a workspace logo when provided. */
export function Logo({ className, logoUrl, name = "CyberSMA Pulse" }: LogoProps) {
  return (
    <div className={cn("flex items-center gap-2.5", className)}>
      {logoUrl ? (
        <img src={logoUrl} alt={name} className="size-7 rounded-md object-contain" />
      ) : (
        <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
          {/* CyberSMA Pulse mark: a dot with monitoring signal arcs. */}
          <svg viewBox="0 0 32 32" className="size-5" aria-hidden="true">
            <path d="M4 17h6l2.2-7 4.1 13 2.8-8H28" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="4" cy="17" r="1.8" fill="currentColor" />
          </svg>
        </span>
      )}
      <span className="text-base font-semibold tracking-tight">{name}</span>
    </div>
  );
}
