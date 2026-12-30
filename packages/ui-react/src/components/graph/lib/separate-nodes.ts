interface PositionedNode {
  id: string;
  x: number;
  y: number;
  size: number;
  community?: number;
}

interface NodeLink {
  source: string;
  target: string;
}

interface LayoutSettings {
  pull: number;
  anchor: number;
  linkedGap: number;
  unlinkedGap: number;
  passes: number;
  maxStep: number;
  clusterSpread: number;
  collisionPasses: number;
}
const defaults: LayoutSettings = {
  pull: 0.45,
  anchor: 0.002,
  linkedGap: 0,
  unlinkedGap: 0.5,
  passes: 64,
  maxStep: 20,
  clusterSpread: 0.2,
  collisionPasses: 16,
};

const MAX_FLAT_GRID = 65_536;
const COLLISION_BATCH = 64;

/** Pull neighbors together, then separate marks on a display copy of the layout. */
export function separateNodes(...args: Parameters<typeof separationPasses>): PositionedNode[] {
  const passes = separationPasses(...args);
  for (;;) {
    const step = passes.next();
    if (step.done) return step.value;
  }
}

// Force scenes check the time budget within a collision pass as well as
// between passes. Keep the grid intact across pauses so pair order is stable.
// Fixed layouts and size changes drain the same iterator synchronously.
export function* separationPasses(
  input: PositionedNode[],
  width: number,
  height: number,
  gap = 0.5,
  links: NodeLink[] = [],
  attractLinked = true,
): Generator<void, PositionedNode[]> {
  const n = input.length;
  const nodes = input.map((node) => ({ ...node }));
  if (n < 2 || Math.min(width, height) <= 100) return nodes;

  const settings = { ...defaults, unlinkedGap: gap };
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const sizes = new Float64Array(n);
  let maxSize = -Infinity;
  for (let i = 0; i < n; i++) {
    const node = nodes[i]!;
    xs[i] = node.x;
    ys[i] = node.y;
    sizes[i] = node.size;
    if (node.size > maxSize) maxSize = node.size;
  }

  // Translate whole communities without changing their internal arrangement.
  if (attractLinked && settings.clusterSpread !== 1) {
    const centers = new Map<number, { x: number; y: number; count: number }>();
    let centerX = 0;
    let centerY = 0;
    for (let i = 0; i < n; i++) {
      centerX += xs[i]! / n;
      centerY += ys[i]! / n;
      const community = nodes[i]!.community;
      if (community === undefined) continue;
      let group = centers.get(community);
      if (!group) {
        group = { x: 0, y: 0, count: 0 };
        centers.set(community, group);
      }
      group.x += xs[i]!;
      group.y += ys[i]!;
      group.count++;
    }
    const factor = settings.clusterSpread - 1;
    for (let i = 0; i < n; i++) {
      const community = nodes[i]!.community;
      if (community === undefined) continue;
      const group = centers.get(community);
      if (!group) continue;
      xs[i] = xs[i]! + (group.x / group.count - centerX) * factor;
      ys[i] = ys[i]! + (group.y / group.count - centerY) * factor;
    }
  }

  const available = Math.min(width, height) - 80;
  const indexes = new Map<string, number>();
  for (let i = 0; i < n; i++) indexes.set(nodes[i]!.id, i);

  const neighbors: Array<Set<number>> = new Array(n);
  for (let i = 0; i < n; i++) neighbors[i] = new Set<number>();

  const pairAList: number[] = [];
  const pairBList: number[] = [];
  for (let k = 0; k < links.length; k++) {
    const link = links[k]!;
    const a = indexes.get(link.source);
    const b = indexes.get(link.target);
    if (a === undefined || b === undefined || a === b || neighbors[a]!.has(b)) continue;
    neighbors[a]!.add(b);
    neighbors[b]!.add(a);
    pairAList.push(a);
    pairBList.push(b);
  }
  const pairCount = pairAList.length;
  const pairA = Int32Array.from(pairAList);
  const pairB = Int32Array.from(pairBList);
  const neighborCounts = new Int32Array(n);
  for (let i = 0; i < n; i++) neighborCounts[i] = neighbors[i]!.size;

  // Peel dangling trees so they can follow their final attachment position.
  // Keep one root in an entirely tree-shaped component.
  const branchChild: number[] = [];
  const branchParent: number[] = [];
  if (attractLinked) {
    const degrees = Int32Array.from(neighborCounts);
    const queue: number[] = [];
    for (let i = 0; i < n; i++) if (degrees[i] === 1) queue.push(i);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const i = queue[cursor]!;
      if (degrees[i] !== 1) continue;
      let parent = -1;
      for (const j of neighbors[i]!) {
        if (degrees[j]! > 0) {
          parent = j;
          break;
        }
      }
      if (parent < 0) continue;
      branchChild.push(i);
      branchParent.push(parent);
      degrees[i] = 0;
      degrees[parent] = degrees[parent]! - 1;
      if (degrees[parent] === 1) queue.push(parent);
    }
  }

  function attachBranches() {
    if (branchChild.length === 0) return;
    const detached = new Uint8Array(n);
    for (let k = 0; k < branchChild.length; k++) detached[branchChild[k]!] = 1;
    let cMinX = Infinity;
    let cMaxX = -Infinity;
    let cMinY = Infinity;
    let cMaxY = -Infinity;
    for (let i = 0; i < n; i++) {
      if (detached[i]) continue;
      const x = xs[i]!;
      const y = ys[i]!;
      if (x < cMinX) cMinX = x;
      if (x > cMaxX) cMaxX = x;
      if (y < cMinY) cMinY = y;
      if (y > cMaxY) cMaxY = y;
    }
    const span = Math.max(cMaxX - cMinX, cMaxY - cMinY, 1);
    for (let index = branchChild.length - 1; index >= 0; index--) {
      const i = branchChild[index]!;
      const parent = branchParent[index]!;
      const angle = Math.atan2(input[i]!.y - input[parent]!.y, input[i]!.x - input[parent]!.x);
      const distance = ((sizes[i]! + sizes[parent]! + settings.unlinkedGap) * span) / available;
      xs[i] = xs[parent]! + Math.cos(angle) * distance;
      ys[i] = ys[parent]! + Math.sin(angle) * distance;
    }
  }

  const anchorX = Float64Array.from(xs);
  const anchorY = Float64Array.from(ys);
  const pullX = new Float64Array(n);
  const pullY = new Float64Array(n);
  const nextNode = new Int32Array(n);
  const dirtyCells = new Int32Array(n);
  let flatHead: Int32Array | null = null;
  let flatTail: Int32Array | null = null;

  const attractionPasses = attractLinked && pairCount > 0 ? settings.passes : 0;
  const totalPasses = attractionPasses + settings.collisionPasses;
  const maxGap = Math.max(gap, settings.linkedGap);
  const linkedGap = settings.linkedGap;
  const pullFactor = settings.pull;
  const anchorFactor = settings.anchor;
  const maxStep = settings.maxStep;

  for (let pass = 0; pass < totalPasses; pass++) {
    if (pass === attractionPasses) attachBranches();

    let minX = xs[0]!;
    let maxX = minX;
    let minY = ys[0]!;
    let maxY = minY;
    for (let i = 1; i < n; i++) {
      const x = xs[i]!;
      const y = ys[i]!;
      if (x < minX) minX = x;
      else if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      else if (y > maxY) maxY = y;
    }

    const unitsPerPixel = Math.max(maxX - minX, maxY - minY, 1) / available;
    const invUnitsPerPixel = 1 / unitsPerPixel;

    let gridMinX = minX;
    let gridMaxX = maxX;
    let gridMinY = minY;
    let gridMaxY = maxY;
    if (pass < attractionPasses) {
      pullX.fill(0);
      pullY.fill(0);
      const stepLimit = maxStep * unitsPerPixel;
      for (let k = 0; k < pairCount; k++) {
        const a = pairA[k]!;
        const b = pairB[k]!;
        const dx = xs[b]! - xs[a]!;
        const dy = ys[b]! - ys[a]!;
        const distance = Math.sqrt(dx * dx + dy * dy);
        const target = (sizes[a]! + sizes[b]! + gap) * unitsPerPixel;
        if (distance <= target) continue;
        const delta = (distance - target) * pullFactor;
        const pull = (delta < stepLimit ? delta : stepLimit) / distance;
        const px = dx * pull;
        const py = dy * pull;
        pullX[a] = pullX[a]! + px;
        pullY[a] = pullY[a]! + py;
        pullX[b] = pullX[b]! - px;
        pullY[b] = pullY[b]! - py;
      }
      for (let i = 0; i < n; i++) {
        const degree = neighborCounts[i]!;
        if (degree === 0) continue;
        const x = xs[i]!;
        const y = ys[i]!;
        // Average neighbor pulls so hubs cannot collapse the entire map;
        // a weak anchor retains the coarse structure of the source layout.
        const nx = x + pullX[i]! / degree + (anchorX[i]! - x) * anchorFactor;
        const ny = y + pullY[i]! / degree + (anchorY[i]! - y) * anchorFactor;
        xs[i] = nx;
        ys[i] = ny;
        if (nx < gridMinX) gridMinX = nx;
        else if (nx > gridMaxX) gridMaxX = nx;
        if (ny < gridMinY) gridMinY = ny;
        else if (ny > gridMaxY) gridMaxY = ny;
      }
    }

    const cellSize = (maxSize * 2 + maxGap) * unitsPerPixel;
    const invCellSize = 1 / cellSize;
    const stride = Math.ceil((maxY - minY) * invCellSize) + 3;
    const offsetX = Math.floor((gridMinX - minX) * invCellSize) - 2;
    const offsetY = Math.floor((gridMinY - minY) * invCellSize) - 2;
    const gridW = Math.floor((gridMaxX - minX) * invCellSize) - offsetX + 3;
    const flatStride = Math.floor((gridMaxY - minY) * invCellSize) - offsetY + 3;
    const totalCells = gridW * flatStride;
    const useFlat = gridW > 0 && flatStride > 0 && totalCells > 0 && totalCells <= MAX_FLAT_GRID;

    let largestOverlap = 0;

    if (useFlat) {
      if (!flatHead || flatHead.length < totalCells) {
        flatHead = new Int32Array(totalCells);
        flatTail = new Int32Array(totalCells);
        flatHead.fill(-1);
      }
      const head = flatHead;
      const tail = flatTail!;
      let dirtyCount = 0;
      let overflow: Map<string, number[]> | null = null;

      const collide = (i: number, j: number, neigh: Set<number>, sizeI: number) => {
        let x = xs[i]! - xs[j]!;
        let y = ys[i]! - ys[j]!;
        const clearance = neigh.has(j) ? linkedGap : gap;
        const minimum = (sizeI + sizes[j]! + clearance + 0.05) * unitsPerPixel;
        const squared = x * x + y * y;
        if (squared >= minimum * minimum) return;
        const distance = Math.sqrt(squared);
        const overlap = (minimum - distance) * invUnitsPerPixel;
        if (overlap > largestOverlap) largestOverlap = overlap;
        if (distance < 1e-10) {
          const angle = ((i * 137.508 + j * 37.1) * Math.PI) / 180;
          x = Math.cos(angle);
          y = Math.sin(angle);
          const displacement = minimum * 0.5;
          xs[i] = xs[i]! + x * displacement;
          ys[i] = ys[i]! + y * displacement;
          xs[j] = xs[j]! - x * displacement;
          ys[j] = ys[j]! - y * displacement;
        } else {
          const displacement = (minimum - distance) / (2 * distance);
          xs[i] = xs[i]! + x * displacement;
          ys[i] = ys[i]! + y * displacement;
          xs[j] = xs[j]! - x * displacement;
          ys[j] = ys[j]! - y * displacement;
        }
      };

      for (let i = 0; i < n; i++) {
        if (i > 0 && i % COLLISION_BATCH === 0) yield;
        const rawCx = Math.floor((xs[i]! - minX) * invCellSize);
        const rawCy = Math.floor((ys[i]! - minY) * invCellSize);
        const neigh = neighbors[i]!;
        const sizeI = sizes[i]!;

        for (let dx = -1; dx <= 1; dx++) {
          const cellX = rawCx + dx;
          const row = cellX - offsetX;
          const rowInBounds = row >= 0 && row < gridW;
          const rowBase = row * flatStride;
          for (let dy = -1; dy <= 1; dy++) {
            const cellY = rawCy + dy;
            const col = cellY - offsetY;
            if (rowInBounds && col >= 0 && col < flatStride) {
              let j = head[rowBase + col]!;
              while (j !== -1) {
                collide(i, j, neigh, sizeI);
                j = nextNode[j]!;
              }
            } else if (overflow !== null) {
              const list = overflow.get(`${cellX},${cellY}`);
              if (list) {
                for (let k = 0; k < list.length; k++) {
                  collide(i, list[k]!, neigh, sizeI);
                }
              }
            }
          }
        }

        const rawNcx = Math.floor((xs[i]! - minX) * invCellSize);
        const rawNcy = Math.floor((ys[i]! - minY) * invCellSize);
        const ncx = rawNcx - offsetX;
        const ncy = rawNcy - offsetY;
        if (ncx >= 0 && ncx < gridW && ncy >= 0 && ncy < flatStride) {
          const key = ncx * flatStride + ncy;
          nextNode[i] = -1;
          if (head[key] === -1) {
            head[key] = i;
            tail[key] = i;
            dirtyCells[dirtyCount++] = key;
          } else {
            nextNode[tail[key]!] = i;
            tail[key] = i;
          }
        } else {
          if (overflow === null) overflow = new Map();
          const key = `${rawNcx},${rawNcy}`;
          const list = overflow.get(key);
          if (list) list.push(i);
          else overflow.set(key, [i]);
        }
      }

      for (let d = 0; d < dirtyCount; d++) {
        head[dirtyCells[d]!] = -1;
      }
    } else {
      const cells = new Map<number, number[]>();
      for (let i = 0; i < n; i++) {
        if (i > 0 && i % COLLISION_BATCH === 0) yield;
        const cx = Math.floor((xs[i]! - minX) * invCellSize);
        const cy = Math.floor((ys[i]! - minY) * invCellSize);
        const neigh = neighbors[i]!;
        const sizeI = sizes[i]!;
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const list = cells.get((cx + dx) * stride + cy + dy);
            if (!list) continue;
            for (let k = 0; k < list.length; k++) {
              const j = list[k]!;
              let x = xs[i]! - xs[j]!;
              let y = ys[i]! - ys[j]!;
              const clearance = neigh.has(j) ? linkedGap : gap;
              const minimum = (sizeI + sizes[j]! + clearance + 0.05) * unitsPerPixel;
              const squared = x * x + y * y;
              if (squared >= minimum * minimum) continue;
              const distance = Math.sqrt(squared);
              const overlap = (minimum - distance) * invUnitsPerPixel;
              if (overlap > largestOverlap) largestOverlap = overlap;
              if (distance < 1e-10) {
                const angle = ((i * 137.508 + j * 37.1) * Math.PI) / 180;
                x = Math.cos(angle);
                y = Math.sin(angle);
                const displacement = minimum * 0.5;
                xs[i] = xs[i]! + x * displacement;
                ys[i] = ys[i]! + y * displacement;
                xs[j] = xs[j]! - x * displacement;
                ys[j] = ys[j]! - y * displacement;
              } else {
                const displacement = (minimum - distance) / (2 * distance);
                xs[i] = xs[i]! + x * displacement;
                ys[i] = ys[i]! + y * displacement;
                xs[j] = xs[j]! - x * displacement;
                ys[j] = ys[j]! - y * displacement;
              }
            }
          }
        }
        const key =
          Math.floor((xs[i]! - minX) * invCellSize) * stride +
          Math.floor((ys[i]! - minY) * invCellSize);
        const cell = cells.get(key);
        if (cell) cell.push(i);
        else cells.set(key, [i]);
      }
    }

    // Finish with collision-only passes so the last spring step cannot leave
    // overlapping marks, including when size-by changes at an existing zoom.
    if (largestOverlap < 0.01 && pass >= attractionPasses) break;
    yield;
  }

  for (let i = 0; i < n; i++) {
    nodes[i]!.x = xs[i]!;
    nodes[i]!.y = ys[i]!;
  }
  return nodes;
}
