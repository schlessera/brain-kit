import type { ReactNode } from "react";
import { SideRail } from "./side-rail.js";
import { MobileTabBar } from "./mobile-tab-bar.js";
import { LazyDesktopPalette } from "./desktop-palette-lazy.js";
import { useChatStore, activeChat } from "../../stores/chat-store.js";
import { usePrincipalStore } from "../../stores/principal-store.js";
import { cn } from "../../lib/utils.js";
import { OneTimeAgentCredentialDialog } from "../settings/one-time-agent-credential.js";
import { useApplyTheme } from "./theme.js";
import { StorageIndicator } from "./storage-indicator.js";
import { PageBoundary } from "./page-boundary.js";

function OneTimeAgentCredentialGate() {
  const hasCredential = usePrincipalStore((state) => state.oneTimeCredential !== null);
  if (!hasCredential) return null;
  return <OneTimeAgentCredentialDialog />;
}

export function AppShell({ children }: { children: ReactNode }) {
  const isStreaming = useChatStore((s) => activeChat(s).isStreaming);
  useApplyTheme();

  return (
    <div className="flex h-[100dvh] bg-background text-foreground">
      <SideRail />
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Amber filament line */}
        <div className={cn("filament", isStreaming && "filament--active")} />
        <StorageIndicator />
        <main className="flex flex-1 flex-col overflow-hidden pb-16 tablet:pb-0">
          <PageBoundary>{children}</PageBoundary>
        </main>
      </div>
      <MobileTabBar />
      <LazyDesktopPalette />
      <OneTimeAgentCredentialGate />
    </div>
  );
}
