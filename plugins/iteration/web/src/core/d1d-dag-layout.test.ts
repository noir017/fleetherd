import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampScale,
  computeDagLayout,
  computeHighlightSets,
  edgeKey,
  fitTransform,
  zoomAroundPoint,
  type DagEdgeData,
  type DagLayerData,
  type DagNodeData,
} from './d1d-dag-layout.js';

function makeNode(id: string, layer: number, extra: Partial<DagNodeData> = {}): DagNodeData {
  return {
    id,
    title: `Task ${id}`,
    status: 'queued',
    priority: 0,
    source: 'manual',
    ready: false,
    layer,
    directPrerequisites: [],
    downstream: [],
    unsatisfied: [],
    blockingChains: [],
    transitiveDownstream: 0,
    ...extra,
  };
}

test('computeDagLayout places layers left-to-right and connects bezier edges', () => {
  const nodes: DagNodeData[] = [makeNode('A', 0), makeNode('B', 1), makeNode('C', 1)];
  const edges: DagEdgeData[] = [
    { taskId: 'B', dependsOnTaskId: 'A', satisfied: true },
    { taskId: 'C', dependsOnTaskId: 'A', satisfied: false },
  ];
  const layers: DagLayerData[] = [
    { layer: 0, taskIds: ['A'] },
    { layer: 1, taskIds: ['B', 'C'] },
  ];

  const layout = computeDagLayout(nodes, edges, layers);
  assert.equal(layout.nodes.length, 3);
  assert.equal(layout.edges.length, 2);
  const posA = layout.nodes.find((n) => n.node.id === 'A')!;
  const posB = layout.nodes.find((n) => n.node.id === 'B')!;
  const posC = layout.nodes.find((n) => n.node.id === 'C')!;
  assert.ok(posB.x > posA.x);
  assert.equal(posB.x, posC.x);
  assert.ok(posC.y > posB.y);
  assert.ok(layout.edges[0]!.path.startsWith('M '));
});

test('computeDagLayout handles 120 tasks smoothly', () => {
  const nodes: DagNodeData[] = [];
  const edges: DagEdgeData[] = [];
  const layerMap = new Map<number, string[]>();
  for (let i = 0; i < 120; i++) {
    const layer = Math.floor(i / 12);
    const id = `T${i}`;
    nodes.push(makeNode(id, layer));
    const list = layerMap.get(layer) ?? [];
    list.push(id);
    layerMap.set(layer, list);
    if (layer > 0) {
      edges.push({ taskId: id, dependsOnTaskId: `T${i - 12}`, satisfied: false });
    }
  }
  const layers: DagLayerData[] = [...layerMap.entries()].map(([layer, taskIds]) => ({ layer, taskIds }));
  const start = performance.now();
  const layout = computeDagLayout(nodes, edges, layers);
  const elapsed = performance.now() - start;
  assert.equal(layout.nodes.length, 120);
  assert.equal(layout.edges.length, 108);
  assert.ok(elapsed < 100, `expected <100ms, got ${elapsed}ms`);
});

test('computeHighlightSets marks blocking chains and transitive downstream', () => {
  const nodes: DagNodeData[] = [
    makeNode('T1', 0, { status: 'failed' }),
    makeNode('T2', 1, {
      directPrerequisites: [{ id: 'T1', title: 'Task T1', status: 'failed' }],
      blockingChains: [[{ id: 'T1', title: 'Task T1', status: 'failed' }, { id: 'T2', title: 'Task T2', status: 'queued' }]],
    }),
    makeNode('T3', 2),
    makeNode('T4', 0),
  ];
  const edges: DagEdgeData[] = [
    { taskId: 'T2', dependsOnTaskId: 'T1', satisfied: false },
    { taskId: 'T3', dependsOnTaskId: 'T2', satisfied: false },
  ];

  const hl = computeHighlightSets('T2', nodes, edges);
  assert.ok(hl.highlightedNodes.has('T1'));
  assert.ok(hl.highlightedNodes.has('T2'));
  assert.ok(hl.highlightedNodes.has('T3'));
  assert.ok(!hl.highlightedNodes.has('T4'));
  assert.ok(hl.blockingEdgeKeys.has(edgeKey('T1', 'T2')));
  assert.ok(hl.downstreamEdgeKeys.has(edgeKey('T2', 'T3')));
});

test('viewport helpers clamp zoom and preserve anchor point', () => {
  assert.equal(clampScale(10), 2.5);
  assert.equal(clampScale(0.01), 0.25);
  const fit = fitTransform(800, 400, 400, 400);
  assert.equal(fit.scale, 0.5);
  const mobileFit = fitTransform(1200, 400, 340, 360, 0.72);
  assert.equal(mobileFit.scale, 0.72);
  assert.equal(mobileFit.x, 0);
  const z = zoomAroundPoint({ x: 0, y: 0, scale: 1 }, 2, 100, 50);
  assert.equal(z.scale, 2);
  assert.equal(z.x, -100);
  assert.equal(z.y, -50);
});
