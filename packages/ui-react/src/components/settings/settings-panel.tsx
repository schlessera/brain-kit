import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  ChevronRight,
  HardDrive,
  KeyRound,
  Laptop,
  Mic,
  Puzzle,
  Server,
  SlidersHorizontal,
  UserRound,
  Workflow,
} from "../icons.js";
import { useUIStore, type SettingsTab } from "../../stores/ui-store.js";
import { SlidePanel } from "../layout/slide-panel.js";
import { useLimited } from "../capability/limited-chip.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import { cn } from "../../lib/utils.js";
import { usePrincipalStore } from "../../stores/principal-store.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { ThemeToggle } from "../layout/theme.js";
import { ShortcutSwitch } from "../layout/shortcut-switch.js";
import {
  Button,
  Callout,
  Icon,
  Label,
  ScreenHeader,
  Surface,
  type IconName,
} from "@schlessera/brain-ui-kit";
import { useStore } from "zustand";
import { useDestinationPress } from "../../hooks/use-destination-press.js";
import { focusFirst, scrollToStart } from "../../lib/destination-start.js";
import type { ModuleSettingsSessionStore } from "./module-settings-state.js";
import { moduleSettingsSession, prefetchModulesList } from "./settings-cache.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";

// The frame stays eager; each data-owning pane loads its own data on activation
// while its JS chunk preloads once Settings opens so tab switches render
// synchronously without suspending.
const ModelsTab = eagerLazyChunk(() =>
  import("./models-tab.js").then((m) => ({ default: m.ModelsTab })),
);
const VoiceTab = eagerLazyChunk(() =>
  import("./voice-tab.js").then((m) => ({ default: m.VoiceTab })),
);
const AccountsTab = eagerLazyChunk(() =>
  import("./accounts-tab.js").then((m) => ({ default: m.AccountsTab })),
);
const PasskeyTab = eagerLazyChunk(() =>
  import("./passkey-tab.js").then((m) => ({ default: m.PasskeyTab })),
);
const DevicesAgentsTab = eagerLazyChunk(() =>
  import("./devices-agents-tab.js").then((m) => ({ default: m.DevicesAgentsTab })),
);
const SkillsTab = eagerLazyChunk(() =>
  import("./skills-tab.js").then((m) => ({ default: m.SkillsTab })),
);
const ModulesTab = eagerLazyChunk(() =>
  import("./modules-tab.js").then((m) => ({ default: m.ModulesTab })),
);
const StorageTab = eagerLazyChunk(() =>
  import("./storage-tab.js").then((m) => ({ default: m.StorageTab })),
);

const SystemTab = eagerLazyChunk(() =>
  import("./system-tab.js").then((m) => ({ default: m.SystemTab })),
);

const TAB_CHUNKS: Partial<Record<SettingsTab, { preload(): Promise<void> }>> = {
  models: ModelsTab,
  voice: VoiceTab,
  accounts: AccountsTab,
  security: PasskeyTab,
  devices: DevicesAgentsTab,
  skills: SkillsTab,
  modules: ModulesTab,
  storage: StorageTab,
  system: SystemTab,
};

/**
 * A standard pane keeps the 720px column, header included. A wide pane spans
 * the window beside the section column; its header row spans with it and only
 * its content caps at 1200px (`WIDE_CONTENT`), for grids, tables and charts
 * (#4538). Its prose keeps the 68ch measure.
 */
type SettingsPaneWidth = "standard" | "wide";

/** One logical inventory at every width; the groups label the desktop column. */
const SECTIONS: Array<{
  id: SettingsTab;
  label: string;
  meta: string;
  group: string;
  icon: IconName;
  glyph: typeof KeyRound;
  width?: SettingsPaneWidth;
}> = [
  {
    id: "appearance",
    label: "Appearance & input",
    meta: "this device",
    group: "This device",
    icon: "settings",
    glyph: SlidersHorizontal,
  },
  {
    id: "models",
    label: "Models",
    meta: "picker",
    group: "This brain",
    icon: "model",
    glyph: SlidersHorizontal,
    width: "wide",
  },
  { id: "voice", label: "Voice", meta: "dictation", group: "This brain", icon: "mic", glyph: Mic },
  {
    id: "accounts",
    label: "Accounts",
    meta: "providers",
    group: "This brain",
    icon: "wallet",
    glyph: UserRound,
  },
  {
    id: "skills",
    label: "Skills",
    meta: "catalog",
    group: "This brain",
    icon: "capability",
    glyph: Puzzle,
    width: "wide",
  },
  {
    id: "modules",
    label: "Modules",
    meta: "workflows",
    group: "This brain",
    icon: "steps",
    glyph: Workflow,
    width: "wide",
  },
  {
    id: "storage",
    label: "Storage",
    meta: "capacity",
    group: "This brain",
    icon: "ledger",
    glyph: HardDrive,
    width: "wide",
  },
  {
    id: "system",
    label: "System",
    meta: "capabilities",
    group: "This brain",
    icon: "health",
    glyph: Server,
    width: "wide",
  },
  {
    id: "security",
    label: "Security",
    meta: "passkeys",
    group: "Access",
    icon: "passkey",
    glyph: KeyRound,
  },
  {
    id: "devices",
    label: "Devices & agents",
    meta: "credentials",
    group: "Access",
    icon: "agent",
    glyph: Laptop,
  },
];
const PANE_QUERY = "(min-width: 900px)";
const TAB_PANE_STYLE = { "--hv-bg": "var(--bk-color-raised)" } as CSSProperties;
const TAB_DRAWER_STYLE = { "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties;
const TAB_ACTIVE_LABEL_STYLE: CSSProperties = { color: "var(--bk-amber-ink)" };

const SettingsTabButton = memo(function SettingsTabButton({
  id,
  section,
  label,
  meta,
  limited,
  group,
  icon,
  glyph: Glyph,
  pane,
  selected,
  focusable,
  disabled,
  onFocusTab,
  onPointerEnterTab,
  onSelectTab,
  onTraverse,
}: {
  id: string;
  section: SettingsTab;
  label: string;
  meta: string;
  /** The server's LIMITED fact in words (#3139); it replaces the meta with the tag. */
  limited?: string;
  group: string;
  icon: IconName;
  glyph: typeof KeyRound;
  pane: boolean;
  selected: boolean;
  focusable: boolean;
  disabled: boolean;
  onFocusTab: (section: SettingsTab) => void;
  onPointerEnterTab: (section: SettingsTab) => void;
  onSelectTab: (section: SettingsTab) => void;
  onTraverse: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      // raw-button: select — composite Settings tab with manual activation
      style={pane ? TAB_PANE_STYLE : TAB_DRAWER_STYLE}
      type="button"
      id={`${id}-tab-${section}`}
      role="tab"
      aria-label={limited ? `${label}, limited` : label}
      aria-selected={selected}
      aria-controls={`${id}-panel-${section}`}
      aria-describedby={pane ? `${id}-group-${group.replaceAll(" ", "-")}` : undefined}
      tabIndex={focusable ? 0 : -1}
      disabled={disabled}
      onFocus={() => onFocusTab(section)}
      onPointerEnter={() => onPointerEnterTab(section)}
      onKeyDown={onTraverse}
      onClick={() => onSelectTab(section)}
      className={cn(
        "bk-row flex min-h-11 shrink-0 items-center transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        pane
          ? "w-full gap-2 rounded-lg px-2.5 py-2 text-left"
          : "gap-1.5 rounded-t-lg px-3 py-2 text-xs font-medium",
        selected
          ? pane
            ? "bg-surface-raised"
            : "border-b-2 border-primary text-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {pane ? (
        <Icon
          icon={icon}
          size={16}
          color={selected ? "var(--bk-amber-ink)" : "var(--bk-color-ink-mute)"}
        />
      ) : (
        <Glyph aria-hidden className="h-3.5 w-3.5" />
      )}
      <span
        className={pane ? "min-w-0 flex-1 text-[12.5px] font-semibold" : undefined}
        style={pane && selected ? TAB_ACTIVE_LABEL_STYLE : undefined}
      >
        {label}
      </span>
      {limited ? (
        <span
          aria-hidden
          data-limited-tag=""
          className="shrink-0 font-[family-name:var(--font-mono)] text-[10px] font-semibold"
          style={TAB_ACTIVE_LABEL_STYLE}
        >
          LIMITED
        </span>
      ) : pane ? (
        <span
          aria-hidden
          className="shrink-0 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground"
        >
          {meta}
        </span>
      ) : null}
    </button>
  );
});

const SettingsPaneHeader = memo(function SettingsPaneHeader({ onClose }: { onClose: () => void }) {
  return (
    <div className="flex shrink-0 items-center border-b border-border pr-3">
      <div className="min-w-0 flex-1">
        <ScreenHeader variant="nav" title="Settings" back={false} divider={false} />
      </div>
      <div className="shrink-0">
        <Button
          label="Close"
          icon="dismiss"
          tone="quiet"
          size="sm"
          block={false}
          onClick={onClose}
        />
      </div>
    </div>
  );
});

/** Approved #1773 placement: Appearance & input is a pane at every width. */
export function SettingsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const settingsProtected = useUIStore((s) => s.settingsNavigationProtected);
  const mintPending = usePrincipalStore((s) => s.mintPending);
  const oneTimeCredential = usePrincipalStore((s) => s.oneTimeCredential);
  const credentialProtected = mintPending || oneTimeCredential !== null;
  const closedBy = credentialProtected || settingsProtected ? "none" : "any";
  const pane = useMediaQuery(PANE_QUERY);
  const panelRef = useRef<HTMLElement>(null);

  return (
    <>
      <SettingsFocusReturn open={open} />
      <SlidePanel
        open={open}
        onClose={onClose}
        title="Settings"
        wide
        mode={pane ? "pane" : "drawer"}
        closedBy={closedBy}
        destination
        panelRef={panelRef}
        returnFocus={false}
      >
        <div className="flex h-full min-h-0 flex-col">
          {pane && <SettingsPaneHeader onClose={onClose} />}
          <SettingsTabsLayout
            open={open}
            pane={pane}
            credentialProtected={credentialProtected}
            panelRef={panelRef}
          />
        </div>
      </SlidePanel>
    </>
  );
}

const SettingsTabsLayout = memo(function SettingsTabsLayout({
  open,
  pane,
  credentialProtected,
  panelRef,
}: {
  open: boolean;
  pane: boolean;
  credentialProtected: boolean;
  panelRef: { current: HTMLElement | null };
}) {
  const tab = useUIStore((s) => s.settingsTab);
  const setTab = useUIStore((s) => s.setSettingsTab);
  const root = useBrainUiRoot();
  const limited = useLimited();
  // Subscribe to auth lock phase and connection account so sign-out/lock or account switches swap to a clean session.
  useStore(root.authLock.state, (s) => s.phase);
  useStore(root.stores.connection, (s) => s.accountKey);
  useStore(root.stores.connection, (s) => s.vpnStatus);
  // Drafts and loaded module lists survive panel close/reopen, page switches
  // and width changes, but never a replacement brain root or auth lock.
  const moduleSession = moduleSettingsSession(root);
  const stripRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const [focusOverride, setFocusOverride] = useState<{
    tab: SettingsTab;
    open: boolean;
    focused: SettingsTab;
  } | null>(null);
  const focusTab =
    focusOverride && focusOverride.tab === tab && focusOverride.open === open
      ? focusOverride.focused
      : tab;
  const tabStateRef = useRef({ tab, open, credentialProtected });
  useLayoutEffect(() => {
    tabStateRef.current = { tab, open, credentialProtected };
  }, [tab, open, credentialProtected]);
  const setFocusTab = useCallback((focused: SettingsTab) => {
    const { tab: curTab, open: curOpen } = tabStateRef.current;
    setFocusOverride((prev) => {
      const current = prev && prev.tab === curTab && prev.open === curOpen ? prev.focused : curTab;
      return current === focused ? prev : { tab: curTab, open: curOpen, focused };
    });
  }, []);
  const [overflow, setOverflow] = useState(false);
  const previousTab = useRef(tab);
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabListScrolled = useRef(false);
  const selected = useCallback(
    () => panelRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'),
    [panelRef],
  );

  useDestinationPress("settings", ({ keyboard }) => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    scrollToStart(panel);
    setFocusTab(tab);
    focusFirst([selected()], keyboard);
  });

  // Preload lazy settings tab JS chunks once Settings opens (zero API requests).
  useEffect(() => {
    if (!open) return;
    void ModulesTab.preload();
    for (const [section, chunk] of Object.entries(TAB_CHUNKS)) {
      if (section !== "modules") void chunk?.preload();
    }
  }, [open]);

  useEffect(() => {
    if (previousTab.current !== tab && open) {
      // The new tabpanel mounts fresh with scrollTop 0, and panelRef is
      // overflow-hidden. Only touch tabListRef if a scroll event marked it
      // scrolled — avoiding a forced synchronous layout on every tab switch.
      if (tabListScrolled.current) {
        tabListRef.current?.scrollTo({ top: 0, behavior: "instant" });
        tabListScrolled.current = false;
      }
      const nextTab = selected();
      const activePanel = panelRef.current?.querySelector<HTMLElement>('[role="tabpanel"]');
      if (
        nextTab &&
        document.activeElement !== nextTab &&
        !activePanel?.contains(document.activeElement)
      ) {
        nextTab.focus({ preventScroll: true });
      }
    }
    previousTab.current = tab;
  }, [tab, open, panelRef, selected]);

  // Scroll only the strip, never the form or an ancestor. Observe the actual
  // drawer width too (tablet drawers do not occupy the whole viewport).
  useEffect(() => {
    const strip = stripRef.current;
    if (!open || pane || !strip) return;
    const keepVisible = () => {
      const button = strip.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!button) return;
      const bounds = strip.getBoundingClientRect();
      const target = button.getBoundingClientRect();
      if (target.left < bounds.left + 8) strip.scrollLeft += target.left - bounds.left - 8;
      else if (target.right > bounds.right - 24)
        strip.scrollLeft += target.right - bounds.right + 24;
      setOverflow(strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1);
    };
    const cue = () => setOverflow(strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1);
    keepVisible();
    const observer = new ResizeObserver(keepVisible);
    observer.observe(strip);
    strip.addEventListener("scroll", cue);
    return () => {
      observer.disconnect();
      strip.removeEventListener("scroll", cue);
    };
  }, [tab, open, pane]);

  const traverse = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      const backward = pane ? "ArrowUp" : "ArrowLeft";
      const forward = pane ? "ArrowDown" : "ArrowRight";
      if (![backward, forward, "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const tabs = [
        ...event.currentTarget
          .closest('[role="tablist"]')!
          .querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ].filter((button) => !button.disabled);
      const index = tabs.indexOf(event.currentTarget);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? tabs.length - 1
            : (index + (event.key === forward ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next]?.focus({ preventScroll: true });
      if (!pane && stripRef.current && tabs[next]) {
        const bounds = stripRef.current.getBoundingClientRect();
        const target = tabs[next].getBoundingClientRect();
        if (target.left < bounds.left + 8)
          stripRef.current.scrollLeft += target.left - bounds.left - 8;
        else if (target.right > bounds.right - 24)
          stripRef.current.scrollLeft += target.right - bounds.right + 24;
      }
    },
    [pane],
  );

  const handleSelectTab = useCallback(
    (section: SettingsTab) => {
      const { tab: curTab, credentialProtected: curProtected } = tabStateRef.current;
      if (!curProtected && section !== curTab) setTab(section);
    },
    [setTab],
  );

  const handlePointerEnterTab = useCallback(
    (section: SettingsTab) => {
      void TAB_CHUNKS[section]?.preload();
      if (section === "modules" && !tabStateRef.current.credentialProtected) {
        void prefetchModulesList(root);
      }
    },
    [root],
  );

  const effectiveFocusTab = credentialProtected ? tab : focusTab;
  const tabs = SECTIONS.map(({ id: section, label, meta, group, icon, glyph }, index) => (
    <Fragment key={section}>
      {pane && SECTIONS[index - 1]?.group !== group && (
        <div
          id={`${id}-group-${group.replaceAll(" ", "-")}`}
          className="px-2.5 pb-1 pt-4 font-[family-name:var(--font-mono)] text-[9.5px] uppercase text-muted-foreground"
        >
          {group}
        </div>
      )}
      <SettingsTabButton
        id={id}
        section={section}
        label={label}
        meta={meta}
        limited={section === "system" ? limited?.name : undefined}
        group={group}
        icon={icon}
        glyph={glyph}
        pane={pane}
        selected={tab === section}
        focusable={effectiveFocusTab === section}
        disabled={credentialProtected && tab !== section}
        onFocusTab={setFocusTab}
        onPointerEnterTab={handlePointerEnterTab}
        onSelectTab={handleSelectTab}
        onTraverse={traverse}
      />
    </Fragment>
  ));
  const width = SECTIONS.find((section) => section.id === tab)?.width ?? "standard";
  // Grids inside the pane stack by this container's width, never the window's.
  const body = (
    <div
      id={`${id}-panel-${tab}`}
      role="tabpanel"
      aria-labelledby={`${id}-tab-${tab}`}
      data-settings-width={width}
      className="@container/settings-pane flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <SectionBody tab={tab} open={open} moduleSession={moduleSession} />
    </div>
  );
  return (
    <div className={pane ? "flex min-h-0 flex-1" : "flex min-h-0 flex-1 flex-col"}>
      {pane ? (
        <nav
          aria-label="Settings sections"
          className="flex w-[216px] shrink-0 flex-col border-r border-border"
        >
          <div
            ref={tabListRef}
            role="tablist"
            aria-label="Settings sections"
            aria-orientation="vertical"
            onScroll={(e) => {
              tabListScrolled.current = e.currentTarget.scrollTop > 0;
            }}
            className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2"
          >
            {tabs}
          </div>
          <div className="shrink-0 border-t border-border px-4 py-3 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground">
            {root.config.appName}
          </div>
        </nav>
      ) : (
        <div className="relative shrink-0 border-b border-border">
          <div
            ref={stripRef}
            role="tablist"
            aria-label="Settings sections"
            aria-orientation="horizontal"
            className="flex gap-1 overflow-x-auto pl-2 pt-2"
          >
            {tabs}
            <span aria-hidden className="w-6 shrink-0" />
          </div>
          {overflow && (
            <span
              aria-hidden
              className="pointer-events-none absolute bottom-0 right-0 top-0 flex w-6 items-center justify-center bg-surface"
            >
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
            </span>
          )}
        </div>
      )}
      {pane ? (
        <div data-settings-pane="" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            className={cn(
              "flex min-h-0 w-full flex-1 flex-col",
              width === "standard" && "max-w-[720px]",
            )}
          >
            {body}
          </div>
        </div>
      ) : (
        body
      )}
    </div>
  );
});

/** Mounted before SlidePanel so its layout capture precedes native autofocus. */
function SettingsFocusReturn({ open }: { open: boolean }) {
  const root = useBrainUiRoot();
  const opener = useRef<HTMLElement | null>(null);
  const previousVisibility = useRef({ open: false, root });
  // This earlier sibling captures before the drawer's layout autofocus.
  // One owner spans widths; resizing or replacing a brain is not a close.
  useLayoutEffect(() => {
    const previous = previousVisibility.current;
    if (previous.root !== root) opener.current = null;
    else if (open && !previous.open)
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let restore = 0;
    if (!open && previous.open && previous.root === root) {
      const target = opener.current;
      // React restores pre-mutation focus after layout cleanups. Restore
      // after that commit, respecting a modal or a newly focused destination.
      restore = requestAnimationFrame(() => {
        const focused = document.activeElement;
        const needsFocus =
          !focused || focused === document.body || focused === document.documentElement;
        if (
          needsFocus &&
          !previousVisibility.current.open &&
          previousVisibility.current.root === root
        )
          focusFirst([target]);
      });
    }
    previousVisibility.current = { open, root };
    return () => {
      if (restore) cancelAnimationFrame(restore);
    };
  }, [open, root]);
  return null;
}

const AppearanceSection = memo(function AppearanceSection() {
  return (
    <div className="flex flex-col">
      <ScreenHeader
        variant="nav"
        title="Appearance & input"
        subtitle="applies on this device only"
        back={false}
        divider={false}
      />
      <div className="flex flex-col gap-2 px-4 pb-4">
        <Label text="Appearance" icon="settings" />
        <Surface pad={0}>
          <div className="flex items-center gap-3 px-3 py-3">
            <Icon icon="settings" size={17} color="var(--bk-color-ink-mute)" />
            <span className="min-w-0 flex-1 text-[12.5px] font-semibold text-foreground">
              Theme
            </span>
            <ThemeToggle />
          </div>
        </Surface>
      </div>
      <div className="flex flex-col gap-2 px-4 pb-4">
        <Label text="Input" icon="capability" />
        <Surface pad={0}>
          <ShortcutSwitch />
        </Surface>
        <ShortcutBanner />
      </div>
    </div>
  );
});

function ShortcutBanner() {
  return (
    <Callout
      variant="banner"
      tone="neutral"
      icon="scope"
      text="Turning single-key shortcuts off also removes the printed keys from buttons — a key that no longer fires should not be advertised."
    />
  );
}

/** Mount only the activated pane, preserving lazy requests and leave guards. */
const SectionBody = memo(function SectionBody({
  tab,
  open,
  moduleSession,
}: {
  tab: SettingsTab;
  open: boolean;
  moduleSession: ModuleSettingsSessionStore;
}) {
  if (tab === "appearance") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <AppearanceSection />
      </div>
    );
  }
  return (
    <LazyChunkBoundary
      key={tab}
      label={`settings-tab:${tab}`}
      message="This settings section couldn’t load. Retry when back online."
    >
      {tab === "models" ? (
        <ModelsTab active={open} />
      ) : tab === "voice" ? (
        <VoiceTab active={open} />
      ) : tab === "accounts" ? (
        <AccountsTab active={open} />
      ) : tab === "skills" ? (
        <SkillsTab active={open} />
      ) : tab === "modules" ? (
        <ModulesTab active={open} session={moduleSession} />
      ) : tab === "storage" ? (
        <StorageTab active={open} />
      ) : tab === "system" ? (
        <SystemTab active={open} />
      ) : tab === "security" ? (
        <PasskeyTab active={open} />
      ) : (
        <DevicesAgentsTab active={open} />
      )}
    </LazyChunkBoundary>
  );
});
