import { useEffect, useRef } from "react";
import { isPdf } from "../backend";
import { crumbsFor, noteTitle, useStore } from "../state/store";
import { foldersToShow, tabPath } from "../state/tabs";
import { formatShortcut } from "../state/appCommands";
import { FilePdf, FileText, Plus, X } from "./icons";

/** The open tabs, in the top bar where the breadcrumb is while only one is open. */
export function TabStrip() {
  const tabs = useStore((s) => s.tabs);
  const activeTab = useStore((s) => s.activeTab);
  const vaultRoot = useStore((s) => s.vaultRoot);
  const selectTab = useStore((s) => s.selectTab);
  const closeTab = useStore((s) => s.closeTab);
  const openPalette = useStore((s) => s.openPalette);
  const activeRef = useRef<HTMLDivElement>(null);
  const paths = tabs.map(tabPath);
  const folders = foldersToShow(paths, vaultRoot ?? "");

  // With more tabs than fit, keep the one in front in view.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab, tabs.length]);

  return (
    <>
      {/* Pressing a tab leaves focus, and the caret, in the note. */}
      <nav className="tabs" aria-label="Tabs" onMouseDown={(e) => e.preventDefault()}>
        {tabs.map((tab, i) => {
          const active = tab.id === activeTab;
          const title = noteTitle(paths[i]);
          const Icon = isPdf(paths[i]) ? FilePdf : FileText;
          return (
            <div
              key={tab.id}
              ref={active ? activeRef : undefined}
              className={`tab${active ? " active" : ""}`}
              onAuxClick={(e) => {
                if (e.button === 1) void closeTab(tab.id);
              }}
            >
              <button className="tab-open" onClick={() => void selectTab(tab.id)} aria-current={active ? "page" : undefined} title={crumbsFor(vaultRoot, paths[i]).join(" / ")}>
                <Icon size={15} />
                <span className="tab-title">{title}</span>
                {folders[i] && <span className="tab-folder">{folders[i]}</span>}
              </button>
              <button className="tab-close" onClick={() => void closeTab(tab.id)} aria-label={`Close ${title}`} title={active ? `Close tab (${formatShortcut("Mod+W")})` : "Close tab"}>
                <X size={12} />
              </button>
            </div>
          );
        })}
      </nav>
      <button className="icon-button" onClick={() => openPalette("", { newTab: true })} aria-label="New tab" title={`New tab (${formatShortcut("Mod+T")})`}>
        <Plus />
      </button>
    </>
  );
}
