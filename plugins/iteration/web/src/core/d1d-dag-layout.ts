export interface DagTaskRef {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly needsRecheck?: boolean;
}

export interface DagNodeData {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly priority: number;
  readonly source: string;
  readonly needsRecheck?: boolean;
  readonly recheckReason?: string;
  readonly waitReason?: string;
  readonly ready: boolean;
  readonly layer: number;
  readonly directPrerequisites: readonly DagTaskRef[];
  readonly downstream: readonly DagTaskRef[];
  readonly unsatisfied: readonly DagTaskRef[];
  readonly blockingChains: readonly (readonly DagTaskRef[])[];
  readonly transitiveDownstream: number;
}

export interface DagEdgeData {
  readonly taskId: string;
  readonly dependsOnTaskId: string;
  readonly satisfied: boolean;
}

export interface DagLayerData {
  readonly layer: number;
  readonly taskIds: readonly string[];
}

export interface PositionedNode {
  readonly node: DagNodeData;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PositionedEdge {
  readonly edge: DagEdgeData;
  readonly path: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface DagLayoutResult {
  readonly nodes: readonly PositionedNode[];
  readonly edges: readonly PositionedEdge[];
  readonly width: number;
  readonly height: number;
}

export interface ViewportTransform {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export interface HighlightSets {
  readonly highlightedNodes: ReadonlySet<string>;
  readonly blockingEdgeKeys: ReadonlySet<string>;
  readonly downstreamEdgeKeys: ReadonlySet<string>;
}

export const NODE_WIDTH = 188;
export const NODE_HEIGHT = 64;
export const LAYER_GAP_X = 72;
export const NODE_GAP_Y = 22;
export const CANVAS_PAD = 28;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2.5;

export function edgeKey(dependsOnTaskId: string, taskId: string): string {
  return `${dependsOnTaskId}->${taskId}`;
}

/**
 * Pure deterministic layered layout using backend-computed topological layers.
 * Linear in nodes + edges so 100+ tasks lay out in < 2ms.
 */
export function computeDagLayout(
  nodes: readonly DagNodeData[],
  edges: readonly DagEdgeData[],
  layers: readonly DagLayerData[],
): DagLayoutResult {
  if (nodes.length === 0) {
    return { nodes: [], edges: [], width: 0, height: 0 };
  }

  const byId = new Map<string, DagNodeData>();
  for (const n of nodes) byId.set(n.id, n);

  const layerList: readonly DagLayerData[] =
    layers.length > 0
      ? layers
      : [{ layer: 0, taskIds: nodes.map((n) => n.id) }];

  let maxLayerHeight = 0;
  for (const l of layerList) {
    const h = l.taskIds.length * NODE_HEIGHT + Math.max(0, l.taskIds.length - 1) * NODE_GAP_Y;
    if (h > maxLayerHeight) maxLayerHeight = h;
  }

  const positioned: PositionedNode[] = [];
  const posById = new Map<string, PositionedNode>();

  layerList.forEach((l, colIdx) => {
    const colHeight = l.taskIds.length * NODE_HEIGHT + Math.max(0, l.taskIds.length - 1) * NODE_GAP_Y;
    const startY = CANVAS_PAD + Math.max(0, (maxLayerHeight - colHeight) / 2);
    const x = CANVAS_PAD + colIdx * (NODE_WIDTH + LAYER_GAP_X);

    l.taskIds.forEach((id, rowIdx) => {
      const node = byId.get(id);
      if (!node) return;
      const y = startY + rowIdx * (NODE_HEIGHT + NODE_GAP_Y);
      const pn: PositionedNode = { node, x, y, width: NODE_WIDTH, height: NODE_HEIGHT };
      positioned.push(pn);
      posById.set(id, pn);
    });
  });

  const positionedEdges: PositionedEdge[] = [];
  for (const e of edges) {
    const src = posById.get(e.dependsOnTaskId);
    const dst = posById.get(e.taskId);
    if (!src || !dst) continue;
    const x1 = src.x + src.width;
    const y1 = src.y + src.height / 2;
    const x2 = dst.x;
    const y2 = dst.y + dst.height / 2;
    const dx = Math.max(32, Math.abs(x2 - x1) * 0.45);
    const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    positionedEdges.push({ edge: e, path, x1, y1, x2, y2 });
  }

  const totalWidth =
    CANVAS_PAD * 2 +
    layerList.length * NODE_WIDTH +
    Math.max(0, layerList.length - 1) * LAYER_GAP_X;
  const totalHeight = CANVAS_PAD * 2 + Math.max(NODE_HEIGHT, maxLayerHeight);

  return {
    nodes: positioned,
    edges: positionedEdges,
    width: totalWidth,
    height: totalHeight,
  };
}

export function computeHighlightSets(
  selectedId: string | null,
  nodes: readonly DagNodeData[],
  edges: readonly DagEdgeData[],
): HighlightSets {
  const highlightedNodes = new Set<string>();
  const blockingEdgeKeys = new Set<string>();
  const downstreamEdgeKeys = new Set<string>();

  if (!selectedId) {
    return { highlightedNodes, blockingEdgeKeys, downstreamEdgeKeys };
  }

  const byId = new Map<string, DagNodeData>();
  for (const n of nodes) byId.set(n.id, n);
  const selected = byId.get(selectedId);
  if (!selected) {
    return { highlightedNodes, blockingEdgeKeys, downstreamEdgeKeys };
  }

  highlightedNodes.add(selectedId);

  // Highlight blocking chains upstream
  for (const chain of selected.blockingChains) {
    for (let i = 0; i < chain.length; i++) {
      highlightedNodes.add(chain[i]!.id);
      if (i + 1 < chain.length) {
        blockingEdgeKeys.add(edgeKey(chain[i]!.id, chain[i + 1]!.id));
      }
    }
  }
  for (const p of selected.directPrerequisites) {
    highlightedNodes.add(p.id);
  }

  // Highlight transitive downstream nodes & edges
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.dependsOnTaskId) ?? [];
    list.push(e.taskId);
    adj.set(e.dependsOnTaskId, list);
  }
  const queue: string[] = [selectedId];
  const seen = new Set<string>([selectedId]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nxt of adj.get(cur) ?? []) {
      downstreamEdgeKeys.add(edgeKey(cur, nxt));
      highlightedNodes.add(nxt);
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }

  return { highlightedNodes, blockingEdgeKeys, downstreamEdgeKeys };
}

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

export function fitTransform(
  layoutWidth: number,
  layoutHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  minReadableScale = 0,
): ViewportTransform {
  if (layoutWidth <= 0 || layoutHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: 0, y: 0, scale: 1 };
  }
  const rawFit = Math.min(1, viewportWidth / layoutWidth, viewportHeight / layoutHeight);
  const scale = clampScale(Math.max(minReadableScale, rawFit));
  const scaledW = layoutWidth * scale;
  const scaledH = layoutHeight * scale;
  const x = scaledW > viewportWidth ? 0 : Math.round((viewportWidth - scaledW) / 2);
  const y = scaledH > viewportHeight ? 0 : Math.round((viewportHeight - scaledH) / 2);
  return { x, y, scale };
}

export function zoomAroundPoint(
  current: ViewportTransform,
  nextScaleRaw: number,
  anchorX: number,
  anchorY: number,
): ViewportTransform {
  const nextScale = clampScale(nextScaleRaw);
  const ratio = nextScale / current.scale;
  return {
    x: anchorX - (anchorX - current.x) * ratio,
    y: anchorY - (anchorY - current.y) * ratio,
    scale: nextScale,
  };
}
