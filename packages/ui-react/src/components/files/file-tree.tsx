import { memo, useCallback, useEffect } from "react";
import { useFileStore } from "../../stores/file-store.js";
import type { FileEntry } from "@schlessera/brain-ui-sdk/internal/client";
import { FileTreeView, TreeRow, fileKind } from "./file-tree-view.js";
import { ageInDays, isStale } from "./staleness.js";
import { useUntrustedMarks } from "./untrusted-marks.js";

/**
 * The container (S7): every node subscribes to the file store for its own
 * expansion, loading, error, active and highlight state, and renders a
 * `TreeRow` with its children rendered the same way. The store owns the
 * directory cache and the requests; the rows own nothing.
 */
export function FileTree() {
  const loadDir = useFileStore((s) => s.loadDir);
  const rootEntries = useFileStore((s) => s.dirCache[""]);
  const rootError = useFileStore((s) => s.dirErrors[""]);

  useEffect(() => {
    if (!rootEntries) {
      void loadDir("");
    }
  }, [rootEntries, loadDir]);

  const retryRoot = useCallback(() => void loadDir(""), [loadDir]);

  return (
    <FileTreeView
      state={rootError ? "error" : rootEntries ? "ready" : "loading"}
      error={rootError}
      onRetry={retryRoot}
    >
      {rootEntries?.map((entry) => (
        <TreeNode key={entry.path} entry={entry} depth={0} />
      ))}
    </FileTreeView>
  );
}

const FileTreeNode = memo(function FileTreeNode({
  entry,
  depth,
}: {
  entry: FileEntry;
  depth: number;
}) {
  const openFile = useFileStore((s) => s.openFile);
  const isActive = useFileStore((s) => s.currentPath === entry.path);
  // Only the host's present records draw a cue; the tree never infers one.
  const marks = useUntrustedMarks();
  const untrusted = marks?.present.has(entry.path) ?? false;

  // Staleness is a fact about a FILE's content. The server sends `mtime` per
  // entry; an older one without it draws nothing rather than guessing.
  const staleDays =
    entry.mtime !== undefined && isStale(entry.mtime) ? ageInDays(entry.mtime) : undefined;

  const onClick = useCallback(() => void openFile(entry.path), [openFile, entry.path]);

  return (
    <TreeRow
      name={entry.name}
      kind={fileKind(entry.name, false, false)}
      depth={depth}
      active={isActive}
      loading={false}
      highlighted={false}
      error={undefined}
      staleDays={staleDays}
      untrusted={untrusted}
      onClick={onClick}
    />
  );
});

const DirTreeNode = memo(function DirTreeNode({
  entry,
  depth,
}: {
  entry: FileEntry;
  depth: number;
}) {
  const expanded = useFileStore((s) => s.expandedDirs.has(entry.path));
  const loading = useFileStore((s) => s.loadingDirs.has(entry.path));
  const childEntries = useFileStore((s) => s.dirCache[entry.path]);
  const childError = useFileStore((s) => s.dirErrors[entry.path]);
  const toggleDir = useFileStore((s) => s.toggleDir);
  const loadDir = useFileStore((s) => s.loadDir);
  const isActive = useFileStore((s) => s.currentPath === entry.path);
  const highlighted = useFileStore((s) => s.highlightedDir === entry.path);
  const setHighlightedDir = useFileStore((s) => s.setHighlightedDir);
  const clearHighlight = useCallback(() => setHighlightedDir(null), [setHighlightedDir]);
  const onClick = useCallback(() => void toggleDir(entry.path), [toggleDir, entry.path]);
  const onRetry = useCallback(() => void loadDir(entry.path), [loadDir, entry.path]);

  // ← / → fold (sixth pass §8). The kit only calls `onFold(true)` on a closed
  // folder and `onFold(false)` on an open one, but the guard keeps the store
  // honest if a stale `kind` and the key disagree for a frame.
  const fold = useCallback(
    (open: boolean) => {
      if (open !== expanded) void toggleDir(entry.path);
    },
    [expanded, toggleDir, entry.path],
  );

  return (
    <TreeRow
      name={entry.name}
      kind={fileKind(entry.name, true, expanded)}
      depth={depth}
      active={isActive}
      loading={loading}
      highlighted={highlighted}
      error={expanded ? childError : undefined}
      staleDays={undefined}
      untrusted={false}
      onClick={onClick}
      onRetry={onRetry}
      onHighlightShown={clearHighlight}
      onFold={fold}
    >
      {expanded && childEntries?.length
        ? childEntries.map((child) => <TreeNode key={child.path} entry={child} depth={depth + 1} />)
        : undefined}
    </TreeRow>
  );
});

const TreeNode = memo(function TreeNode({ entry, depth }: { entry: FileEntry; depth: number }) {
  return entry.type === "dir" ? (
    <DirTreeNode entry={entry} depth={depth} />
  ) : (
    <FileTreeNode entry={entry} depth={depth} />
  );
});
