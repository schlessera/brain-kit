import type { Database } from "bun:sqlite";
import type { LinkWalk } from "./types.js";
/**
 * The wiki-link walk behind the `brain_graph` MCP tool (through `walkLinks`)
 * and the query API: the edges reached from a starting document, and the
 * documents those edges touch. It runs on the caller's already pinned read
 * transaction, with cached statements. `afterEdges` runs between the
 * traversal and the node lookup.
 */
export function linkWalk(
  db: Database,
  opts: {
    path: string;
    depth: number;
    direction: "outgoing" | "incoming" | "both";
  },
  afterEdges?: () => void,
): LinkWalk {
  const edges: LinkWalk["edges"] = [];
  const visited = new Set<string>();
  let frontier = new Set<string>([opts.path]);
  const outgoingSingle =
    opts.direction === "outgoing" || opts.direction === "both"
      ? db.query<
          { source: string; target: string; resolved: number },
          [string]
        >(`SELECT d.path AS source, COALESCE(t.path, l.target) AS target,
          t.id IS NOT NULL AS resolved
       FROM links l
       JOIN documents d ON d.id = l.source_id
       LEFT JOIN documents t ON t.id = l.target_id
       WHERE d.path = ?`)
      : null;
  const incomingSingle =
    opts.direction === "incoming" || opts.direction === "both"
      ? db.query<
          { source: string; target: string },
          [string]
        >(`SELECT d2.path AS source, d.path AS target
       FROM links l
       JOIN documents d ON d.id = l.target_id
       JOIN documents d2 ON d2.id = l.source_id
       WHERE d.path = ?`)
      : null;
  let outgoingBatch: ReturnType<
    typeof db.query<{ source: string; target: string; resolved: number }, [string]>
  > | null = null;
  let incomingBatch: ReturnType<
    typeof db.query<{ source: string; target: string }, [string]>
  > | null = null;

  for (let hop = 0; hop < opts.depth; hop++) {
    const batch: string[] = [];
    for (const currentPath of frontier) {
      if (visited.has(currentPath)) continue;
      visited.add(currentPath);
      batch.push(currentPath);
    }
    if (batch.length === 0) break;

    const single = batch.length === 1;
    const param = single ? batch[0]! : JSON.stringify(batch);
    let outBySource: Map<
      string,
      Array<{ source: string; target: string; resolved: number }>
    > | null = null;
    if (outgoingSingle) {
      outBySource = new Map();
      const stmt = single
        ? outgoingSingle
        : (outgoingBatch ??= db.query<
            { source: string; target: string; resolved: number },
            [string]
          >(`SELECT d.path AS source, COALESCE(t.path, l.target) AS target,
          t.id IS NOT NULL AS resolved
       FROM links l
       JOIN documents d ON d.id = l.source_id
       LEFT JOIN documents t ON t.id = l.target_id
       WHERE d.path IN (SELECT value FROM json_each(?))`));
      // A target_id whose document is gone reads as unresolved, with
      // the raw link text as its target.
      for (const row of stmt.all(param)) {
        const list = outBySource.get(row.source);
        if (list) list.push(row);
        else outBySource.set(row.source, [row]);
      }
    }
    let inByTarget: Map<string, Array<{ source: string; target: string }>> | null = null;
    if (incomingSingle) {
      inByTarget = new Map();
      const stmt = single
        ? incomingSingle
        : (incomingBatch ??= db.query<
            { source: string; target: string },
            [string]
          >(`SELECT d2.path AS source, d.path AS target
       FROM links l
       JOIN documents d ON d.id = l.target_id
       JOIN documents d2 ON d2.id = l.source_id
       WHERE d.path IN (SELECT value FROM json_each(?))`));
      for (const row of stmt.all(param)) {
        const list = inByTarget.get(row.target);
        if (list) list.push(row);
        else inByTarget.set(row.target, [row]);
      }
    }

    const nextFrontier = new Set<string>();
    for (const currentPath of batch) {
      if (outBySource) {
        for (const row of outBySource.get(currentPath) ?? []) {
          const resolved = row.resolved === 1;
          edges.push({ source: row.source, target: row.target, resolved });
          if (resolved) nextFrontier.add(row.target);
        }
      }
      if (inByTarget) {
        for (const row of inByTarget.get(currentPath) ?? []) {
          edges.push({ source: row.source, target: row.target, resolved: true });
          nextFrontier.add(row.source);
        }
      }
    }
    frontier = nextFrontier;
  }
  const seen = new Set<string>();
  const uniqueEdges = edges.filter((e) => {
    const key = `${e.source}->${e.target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  afterEdges?.();
  // Every source is a document; a target is one only when resolved.
  const touched = new Set<string>();
  for (const e of uniqueEdges) {
    touched.add(e.source);
    if (e.resolved) touched.add(e.target);
  }
  const nodes =
    touched.size === 0
      ? []
      : (db
          .query(`SELECT path, title, type, summary, updated FROM documents
     WHERE path IN (SELECT value FROM json_each(?))
     ORDER BY path`)
          .all(JSON.stringify([...touched])) as LinkWalk["nodes"]);
  return { edges: uniqueEdges, nodes };
}
