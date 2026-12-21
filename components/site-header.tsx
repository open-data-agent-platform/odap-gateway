import Link from "next/link";
import { Menu, Database, DatabaseZap } from "lucide-react";
import { AccountMenu } from "@/components/account-menu";
import { MainSiteBar } from "@/components/main-site-bar";
import { gatewayPath } from "@/lib/gateway-path";
import { SOURCE_REPOSITORY_URL } from "@/lib/open-source";
import { cn } from "@/lib/utils";

type NavKey =
  | "query"
  | "sql"
  | "schemas"
  | "approvals"
  | "cost"
  | "policies"
  | "docs"
  | "source";

const navItems = [
  { href: "/sql", label: "SQL", key: "sql", compact: true },
  { href: "/schemas", label: "Schemas", key: "schemas" },
  { href: "/approvals", label: "Approvals", key: "approvals" },
  { href: "/cost", label: "Cost", key: "cost" },
  { href: "/team/policies", label: "Policies", key: "policies" },
  { href: "/docs", label: "Docs", key: "docs" },
  { href: SOURCE_REPOSITORY_URL, label: "Source Code", key: "source", external: true }
] satisfies Array<{
  href: string;
  label: string;
  key: NavKey;
  compact?: boolean;
  external?: boolean;
}>;

export function SiteHeader({ active = "query", showDemoBadge = true }: { active?: NavKey; showDemoBadge?: boolean }) {
  const links = navItems.map((item) => {
    const className = cn(
      "rounded-md px-3 py-1.5 text-sm font-medium transition",
      item.compact ? "px-2 text-xs" : "",
      active === item.key
        ? "bg-[#4285f4]/[0.15] text-[#60a5fa] shadow-[0_0_18px_rgba(66,133,244,0.12)]"
        : item.compact || item.external
          ? "bg-[#4285f4]/10 text-[#60a5fa]"
          : "text-slate-300 hover:bg-white/[0.06] hover:text-slate-200"
    );

    return item.external ? (
      <a
        key={item.href + item.label}
        href={item.href}
        target="_blank"
        rel="noreferrer"
        className={className}
      >
        {item.label}
      </a>
    ) : (
      <Link
        key={item.href + item.label}
        href={item.href}
        aria-current={item.key === active ? "page" : undefined}
        className={className}
      >
        {item.label}
      </Link>
    );
  });
  return (
    <header className="sticky top-0 z-40 border-b border-white/10 bg-[#070a12]/[0.86] backdrop-blur-xl">
      <MainSiteBar />
      <div className="mx-auto flex min-h-14 max-w-[1480px] flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-2 sm:gap-5">
          <a href={gatewayPath("/")} className="flex shrink-0 items-center gap-2 text-slate-50">
            <span className="glow-border flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-[#4285f4] via-[#a855f7] to-[#34a853] text-white shadow-[0_0_24px_rgba(66,133,244,0.28)]">
              <DatabaseZap className="h-4 w-4" aria-hidden="true" />
            </span>
            <span className="text-sm font-semibold tracking-normal sm:text-base">
              ODAP Gateway
            </span>
          </a>

          <nav className="hidden items-center gap-1 xl:flex" aria-label="Primary">{links}</nav>
        </div>

        <div className="flex items-center gap-2">
          {showDemoBadge && <div className="hidden items-center rounded-lg border border-white/10 bg-white/[0.035] p-1 text-xs text-slate-300 sm:flex">
            <span className="inline-flex items-center gap-1.5 rounded-md px-2 py-1">
              <Database className="h-3.5 w-3.5" />
              demo
            </span>
            <span className="rounded-md bg-white/[0.06] px-2 py-1 font-medium text-slate-300">
              local
            </span>
          </div>}
          <details className="relative xl:hidden">
            <summary aria-label="Gateway menu" className="focus-ring flex h-9 w-9 cursor-pointer list-none items-center justify-center rounded-md text-slate-100">
              <Menu className="h-5 w-5" aria-hidden />
            </summary>
            <nav aria-label="Gateway navigation" className="absolute right-0 top-full z-50 mt-2 grid max-h-[65vh] w-44 gap-1 overflow-auto rounded-md border border-white/20 bg-[#0d1626] p-2 shadow-xl">
              {links}
            </nav>
          </details>
          <AccountMenu />
        </div>
      </div>
      {showDemoBadge && <p className="px-3 pb-2 text-xs text-slate-300 sm:hidden">Demo / local</p>}
    </header>
  );
}
