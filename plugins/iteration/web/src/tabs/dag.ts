import type { UiBadgeTone } from 'fleetherd-webview-sdk';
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
  type DagTaskRef,
  type ViewportTransform,
} from '../core/d1d-dag-layout.js';
import { ensureD1dStyles } from '../core/d1d-styles.js';
import { listTabs, registerTab } from '../core/registry.js';
import type { TabContext, TabHandle } from '../core/types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

interface DagSummary {
  readonly totalTasks: number;
  readonly totalEdges: number;
  readonly readyCount: number;
  readonly runningCount: number;
  readonly blockedCount: number;
  readonly doneCount: number;
  readonly failedCount: number;
  readonly recheckCount: number;
  readonly layerCount: number;
  readonly recommendListMode: boolean;
  readonly denseReason?: string;
}

interface DagResponse {
  readonly iterationId: string;
  readonly summary: DagSummary;
  readonly nodes: readonly DagNodeData[];
  readonly edges: readonly DagEdgeData[];
  readonly layers: readonly DagLayerData[];
  readonly revision: number;
  readonly latestSeq: number;
}

interface RpcErrorLike {
  readonly message?: string;
  readonly data?: {
    readonly code?: string;
    readonly cycle?: readonly DagTaskRef[];
  };
}

function taskStatusKey(status: string): string {
  switch (status) {
    case 'pending_approval':
      return 'dag.statusPendingApproval';
    case 'running':
      return 'dag.statusRunning';
    case 'verifying':
      return 'dag.statusVerifying';
    case 'pending_accept':
      return 'dag.statusPendingAccept';
    case 'accepted':
      return 'dag.statusAccepted';
    case 'failed':
      return 'dag.statusFailed';
    case 'blocked':
      return 'dag.statusBlocked';
    case 'reopened':
      return 'dag.statusReopened';
    case 'skipped':
      return 'dag.statusSkipped';
    case 'cancelled':
      return 'dag.statusCancelled';
    case 'queued':
    default:
      return 'dag.statusQueued';
  }
}

function taskStatusTone(status: string, needsRecheck?: boolean): UiBadgeTone {
  if (needsRecheck) return 'warn';
  switch (status) {
    case 'accepted':
      return 'ok';
    case 'running':
    case 'verifying':
      return 'accent';
    case 'failed':
      return 'err';
    case 'blocked':
    case 'reopened':
    case 'pending_accept':
    case 'pending_approval':
      return 'warn';
    default:
      return 'neutral';
  }
}

/** Distinct geometric status glyph (so status is never conveyed by color alone). */
function createStatusGlyph(status: string, needsRecheck?: boolean): SVGElement {
  const g = document.createElementNS(SVG_NS, 'g');
  g.setAttribute('transform', 'translate(14, 16)');
  g.setAttribute('fill', 'none');
  g.setAttribute('stroke-width', '2');
  g.setAttribute('stroke-linecap', 'round');
  g.setAttribute('stroke-linejoin', 'round');

  const mk = (tag: string, attrs: Record<string, string>): SVGElement => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };

  if (needsRecheck) {
    g.setAttribute('stroke', 'var(--fh-warn)');
    g.append(
      mk('polygon', { points: '8,1 15,14 1,14' }),
      mk('line', { x1: '8', y1: '6', x2: '8', y2: '10' }),
    );
    return g;
  }

  switch (status) {
    case 'accepted':
      g.setAttribute('stroke', 'var(--fh-ok)');
      g.append(
        mk('circle', { cx: '8', cy: '8', r: '7' }),
        mk('path', { d: 'M5 8.2 L7.2 10.5 L11.5 5.8' }),
      );
      break;
    case 'failed':
      g.setAttribute('stroke', 'var(--fh-err)');
      g.append(
        mk('circle', { cx: '8', cy: '8', r: '7' }),
        mk('path', { d: 'M5.5 5.5 L10.5 10.5 M10.5 5.5 L5.5 10.5' }),
      );
      break;
    case 'running':
    case 'verifying':
      g.setAttribute('stroke', 'var(--fh-accent)');
      g.append(
        mk('polygon', { points: '5,3 13,8 5,13', fill: 'var(--fh-accent)' }),
      );
      break;
    case 'blocked':
    case 'reopened':
    case 'pending_accept':
    case 'pending_approval':
      g.setAttribute('stroke', 'var(--fh-warn)');
      g.append(
        mk('rect', { x: '2', y: '2', width: '12', height: '12', rx: '2' }),
        mk('line', { x1: '5', y1: '8', x2: '11', y2: '8' }),
      );
      break;
    default:
      g.setAttribute('stroke', 'var(--fh-fg-dim)');
      g.append(mk('circle', { cx: '8', cy: '8', r: '6', 'stroke-dasharray': '3 2' }));
      break;
  }
  return g;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function formatDagError(err: unknown, t: TabContext['t']): string {
  const e = err as RpcErrorLike | undefined;
  const code = e?.data?.code;
  if (code === 'dag_cycle') {
    const cycle = e?.data?.cycle ?? [];
    const chain = cycle.map((c) => c.title || c.id).join(' → ');
    return t('dag.errorCycle', { chain: chain || '?' });
  }
  if (code === 'dag_self_dependency') return t('dag.errorSelf');
  if (code === 'dag_duplicate_edge') return t('dag.errorDuplicate');
  if (code === 'dag_missing_task') return t('dag.errorMissing');
  return err instanceof Error ? err.message : String(err);
}

registerTab({
  id: 'dag',
  labelKey: 'dag.tabTitle',
  icon: 'fork',
  order: 20,
  mount(ctx: TabContext): TabHandle {
    ensureD1dStyles();
    let currentCtx = ctx;
    let data: DagResponse | null = null;
    let loading = true;
    let loadError: string | null = null;
    let disposed = false;

    let viewMode: 'graph' | 'layers' = 'graph';
    let userPickedMode = false;
    let selectedTaskId: string | null = null;
    let searchText = '';
    const collapsedLayers = new Set<number>();

    let transform: ViewportTransform = { x: 0, y: 0, scale: 1 };
    let needsInitialFit = true;
    let worldGroup: SVGGElement | null = null;

    const root = document.createElement('div');
    root.className = 'd1d-stack';
    ctx.container.replaceChildren(root);

    const bannerSlot = document.createElement('div');
    const toolbarSlot = document.createElement('div');
    const mainSlot = document.createElement('div');
    root.append(bannerSlot, toolbarSlot, mainSlot);

    // Persistent containers inside mainSlot to keep SVG pan/zoom smooth and avoid lit-html/DOM collisions
    const workspaceEl = document.createElement('div');
    workspaceEl.className = 'd1d-dag-workspace';
    const leftPane = document.createElement('div');
    leftPane.className = 'd1d-stack';
    const graphHost = document.createElement('div');
    const layersHost = document.createElement('div');
    leftPane.append(graphHost, layersHost);
    const inspectorHost = document.createElement('aside');
    inspectorHost.className = 'd1d-inspector';
    workspaceEl.append(leftPane, inspectorHost);

    const emptyHost = document.createElement('div');
    mainSlot.append(emptyHost, workspaceEl);

    const applyWorldTransform = (): void => {
      if (!worldGroup) return;
      worldGroup.setAttribute(
        'transform',
        `translate(${transform.x.toFixed(1)}, ${transform.y.toFixed(1)}) scale(${transform.scale.toFixed(3)})`,
      );
    };

    const selectTask = (taskId: string | null): void => {
      selectedTaskId = taskId;
      renderAll();
    };

    const navigateToTaskDetail = (taskId: string): void => {
      const hasBoard = listTabs().some((tb) => tb.id === 'board');
      if (!hasBoard) {
        currentCtx.ui.showToast(currentCtx.t('dag.taskDetailUnavailable'), { tone: 'info' });
        return;
      }
      currentCtx.navigate({
        page: 'detail',
        iterationId: currentCtx.iterationId,
        tab: 'board',
        params: { taskId },
      });
    };

    const openAddDependencyDialog = (): void => {
      if (!data || data.nodes.length < 2) return;
      const { ui, t } = currentCtx;
      let taskId = selectedTaskId ?? data.nodes[0]!.id;
      let dependsOnTaskId = data.nodes.find((n) => n.id !== taskId)?.id ?? data.nodes[0]!.id;

      const options = data.nodes.map((n) => ({ value: n.id, label: n.title }));
      const formHost = document.createElement('div');
      formHost.className = 'd1d-dialog-form';

      const renderForm = (): void => {
        ui.render(
          ui.html`
            ${ui.renderFieldRow({
              label: t('dag.addDialogTaskLabel'),
              control: ui.renderSelect({
                value: taskId,
                options,
                onChange: (v) => {
                  taskId = v;
                  renderForm();
                },
              }),
            })}
            ${ui.renderFieldRow({
              label: t('dag.addDialogPrereqLabel'),
              control: ui.renderSelect({
                value: dependsOnTaskId,
                options,
                onChange: (v) => {
                  dependsOnTaskId = v;
                  renderForm();
                },
              }),
            })}
          `,
          formHost,
        );
      };
      renderForm();

      const dlg = ui.openDialog({
        title: t('dag.addDialogTitle'),
        confirmLabel: t('dag.addDialogConfirm'),
        body: formHost,
        async onConfirm() {
          if (!taskId || !dependsOnTaskId) {
            dlg.setError(t('dag.addDialogRequired'));
            return false;
          }
          if (taskId === dependsOnTaskId) {
            dlg.setError(t('dag.addDialogSameError'));
            return false;
          }
          dlg.setError(null);
          try {
            const res = (await currentCtx.sdk.call('ui.iteration.dag.update', {
              iterationId: currentCtx.iterationId,
              add: [{ taskId, dependsOnTaskId }],
            })) as DagResponse;
            if (!disposed) {
              data = res;
              currentCtx.recordCursor(res.revision, res.latestSeq);
              ui.showToast(t('dag.edgeAddedToast'), { tone: 'ok' });
              renderAll();
            }
            return true;
          } catch (err) {
            dlg.setError(formatDagError(err, t));
            return false;
          }
        },
      });
    };

    const removeDependency = async (taskId: string, dep: DagTaskRef, taskTitle: string): Promise<void> => {
      const { ui, t } = currentCtx;
      const ok = await ui.openConfirmDialog({
        title: t('dag.removeEdgeConfirmTitle'),
        body: t('dag.removeEdgeConfirmBody', { dep: dep.title, task: taskTitle }),
        danger: true,
      });
      if (!ok) return;
      try {
        const res = (await currentCtx.sdk.call('ui.iteration.dag.update', {
          iterationId: currentCtx.iterationId,
          remove: [{ taskId, dependsOnTaskId: dep.id }],
        })) as DagResponse;
        if (!disposed) {
          data = res;
          currentCtx.recordCursor(res.revision, res.latestSeq);
          ui.showToast(t('dag.edgeRemovedToast'), { tone: 'ok' });
          renderAll();
        }
      } catch (err) {
        ui.showToast(formatDagError(err, t), { tone: 'err' });
      }
    };

    const renderBanner = (): void => {
      const { ui, t } = currentCtx;
      if (!data) {
        ui.render(ui.nothing, bannerSlot);
        return;
      }
      const s = data.summary;
      const warnParts: string[] = [];
      if (s.blockedCount > 0) warnParts.push(t('dag.summaryBlocked', { blocked: s.blockedCount }));
      if (s.failedCount > 0) warnParts.push(t('dag.summaryFailed', { failed: s.failedCount }));
      if (s.recheckCount > 0) warnParts.push(t('dag.summaryRecheck', { recheck: s.recheckCount }));
      const hasWarn = s.failedCount > 0 || s.recheckCount > 0;

      ui.render(
        ui.html`
          <div class=${hasWarn ? 'd1d-banner d1d-banner--warn' : 'd1d-banner'}>
            <div class="d1d-banner-main">
              <div class="d1d-banner-title">
                ${t('dag.summaryNormal', { tasks: s.totalTasks, edges: s.totalEdges, ready: s.readyCount })}
              </div>
              ${warnParts.length > 0
                ? ui.html`<div class="d1d-banner-sub">${warnParts.join(' · ')}</div>`
                : ui.nothing}
              ${s.recommendListMode
                ? ui.html`<div class="d1d-banner-sub">${t('dag.denseHint', { count: s.totalTasks })}</div>`
                : ui.nothing}
            </div>
            ${data.nodes.length >= 2
              ? ui.html`
                  <button
                    class="fh-btn fh-btn--primary d1d-btn-touch"
                    type="button"
                    data-d1d-add-edge
                    @click=${() => openAddDependencyDialog()}
                  >
                    ${t('dag.actionAddEdge')}
                  </button>
                `
              : ui.nothing}
          </div>
        `,
        bannerSlot,
      );
    };

    const renderToolbar = (): void => {
      const { ui, t } = currentCtx;
      if (!data || data.nodes.length === 0) {
        ui.render(ui.nothing, toolbarSlot);
        return;
      }
      ui.render(
        ui.html`
          <div class="d1d-toolbar">
            <div class="d1d-toolbar-group">
              ${ui.renderSegmented({
                value: viewMode,
                options: [
                  { value: 'graph', label: t('dag.viewGraph') },
                  { value: 'layers', label: t('dag.viewLayers') },
                ],
                onChange: (val) => {
                  viewMode = val === 'layers' ? 'layers' : 'graph';
                  userPickedMode = true;
                  if (viewMode === 'graph') needsInitialFit = true;
                  renderAll();
                },
              })}
            </div>
            ${viewMode === 'layers'
              ? ui.html`
                  <div class="d1d-toolbar-group">
                    <input
                      class="d1d-input"
                      type="search"
                      style="width: 190px"
                      .value=${searchText}
                      placeholder=${t('dag.searchPlaceholder')}
                      @input=${(ev: Event) => {
                        searchText = (ev.target as HTMLInputElement).value;
                        renderLayers();
                      }}
                    />
                    <button
                      class="fh-btn fh-btn--ghost d1d-btn-touch"
                      type="button"
                      @click=${() => {
                        collapsedLayers.clear();
                        renderLayers();
                      }}
                    >
                      ${t('dag.expandAll')}
                    </button>
                    <button
                      class="fh-btn fh-btn--ghost d1d-btn-touch"
                      type="button"
                      @click=${() => {
                        if (data) {
                          for (const l of data.layers) collapsedLayers.add(l.layer);
                        }
                        renderLayers();
                      }}
                    >
                      ${t('dag.collapseAll')}
                    </button>
                  </div>
                `
              : ui.html`
                  <div class="d1d-dag-legend">
                    <span>${t('dag.legendPrefix')}</span>
                    <span class="d1d-legend-item">${t('dag.statusAccepted')}</span>
                    <span class="d1d-legend-item">${t('dag.statusRunning')}</span>
                    <span class="d1d-legend-item">${t('dag.statusBlocked')}</span>
                    <span class="d1d-legend-item">${t('dag.statusFailed')}</span>
                  </div>
                `}
          </div>
        `,
        toolbarSlot,
      );
    };

    const renderGraph = (): void => {
      if (!data || viewMode !== 'graph') {
        graphHost.hidden = true;
        return;
      }
      graphHost.hidden = false;
      const { t } = currentCtx;
      const layout = computeDagLayout(data.nodes, data.edges, data.layers);
      const hl = computeHighlightSets(selectedTaskId, data.nodes, data.edges);
      const hasSel = selectedTaskId !== null && hl.highlightedNodes.size > 0;

      const viewport = document.createElement('div');
      viewport.className = 'd1d-dag-viewport';
      viewport.setAttribute('data-d1d-dag-viewport', '1');

      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'd1d-dag-svg');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', t('dag.tabTitle'));

      const defs = document.createElementNS(SVG_NS, 'defs');
      const addMarker = (id: string, color: string): void => {
        const m = document.createElementNS(SVG_NS, 'marker');
        m.setAttribute('id', id);
        m.setAttribute('viewBox', '0 0 10 10');
        m.setAttribute('refX', '9');
        m.setAttribute('refY', '5');
        m.setAttribute('markerWidth', '6');
        m.setAttribute('markerHeight', '6');
        m.setAttribute('orient', 'auto-start-reverse');
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', 'M 0 1 L 10 5 L 0 9 z');
        p.setAttribute('fill', color);
        m.appendChild(p);
        defs.appendChild(m);
      };
      addMarker('d1d-arrow-default', 'var(--fh-line)');
      addMarker('d1d-arrow-ok', 'var(--fh-ok)');
      addMarker('d1d-arrow-block', 'var(--fh-err)');
      addMarker('d1d-arrow-down', 'var(--fh-accent)');
      svg.appendChild(defs);

      const world = document.createElementNS(SVG_NS, 'g');
      worldGroup = world;
      svg.appendChild(world);

      // Draw edges
      for (const pe of layout.edges) {
        const key = edgeKey(pe.edge.dependsOnTaskId, pe.edge.taskId);
        const pathEl = document.createElementNS(SVG_NS, 'path');
        pathEl.setAttribute('d', pe.path);
        const classes = ['d1d-edge'];
        let marker = 'url(#d1d-arrow-default)';
        if (hl.blockingEdgeKeys.has(key)) {
          classes.push('d1d-edge--blocking');
          marker = 'url(#d1d-arrow-block)';
        } else if (hl.downstreamEdgeKeys.has(key)) {
          classes.push('d1d-edge--downstream');
          marker = 'url(#d1d-arrow-down)';
        } else if (pe.edge.satisfied) {
          classes.push('d1d-edge--satisfied');
          marker = 'url(#d1d-arrow-ok)';
        }
        if (hasSel && !hl.blockingEdgeKeys.has(key) && !hl.downstreamEdgeKeys.has(key)) {
          classes.push('d1d-edge--dim');
        }
        pathEl.setAttribute('class', classes.join(' '));
        pathEl.setAttribute('marker-end', marker);
        world.appendChild(pathEl);
      }

      // Draw nodes
      for (const pn of layout.nodes) {
        const g = document.createElementNS(SVG_NS, 'g');
        const cls = ['d1d-node', `d1d-node--${pn.node.status}`];
        if (pn.node.id === selectedTaskId) cls.push('d1d-node--selected');
        if (hasSel && !hl.highlightedNodes.has(pn.node.id)) cls.push('d1d-node--dim');
        g.setAttribute('class', cls.join(' '));
        g.setAttribute('transform', `translate(${pn.x}, ${pn.y})`);
        g.setAttribute('data-task-id', pn.node.id);
        g.setAttribute('tabindex', '0');
        g.setAttribute('role', 'button');

        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('class', 'd1d-node-rect');
        rect.setAttribute('width', String(pn.width));
        rect.setAttribute('height', String(pn.height));
        rect.setAttribute('rx', '10');
        g.appendChild(rect);

        g.appendChild(createStatusGlyph(pn.node.status, pn.node.needsRecheck));

        const titleEl = document.createElementNS(SVG_NS, 'text');
        titleEl.setAttribute('class', 'd1d-node-title');
        titleEl.setAttribute('x', '38');
        titleEl.setAttribute('y', '28');
        titleEl.textContent = truncateText(pn.node.title, 18);
        g.appendChild(titleEl);

        const statusText = document.createElementNS(SVG_NS, 'text');
        statusText.setAttribute('class', 'd1d-node-status');
        statusText.setAttribute('x', '38');
        statusText.setAttribute('y', '48');
        const statusLabel = pn.node.needsRecheck
          ? `${t(taskStatusKey(pn.node.status))} · ${t('dag.recheckBadge')}`
          : pn.node.ready
            ? `${t(taskStatusKey(pn.node.status))} · ${t('dag.readyBadge')}`
            : t(taskStatusKey(pn.node.status));
        statusText.textContent = truncateText(statusLabel, 22);
        g.appendChild(statusText);

        const onActivate = (ev: Event): void => {
          ev.stopPropagation();
          selectTask(pn.node.id);
        };
        g.addEventListener('click', onActivate);
        g.addEventListener('keydown', (ev: KeyboardEvent) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            selectTask(pn.node.id);
          }
        });
        world.appendChild(g);
      }

      // Pan + wheel zoom + mobile two-finger pinch zoom
      let dragging = false;
      let dragStartX = 0;
      let dragStartY = 0;
      let dragOriginX = 0;
      let dragOriginY = 0;
      let pinchStartDist = 0;
      let pinchStartScale = 1;

      viewport.addEventListener('mousedown', (ev) => {
        if ((ev.target as Element)?.closest?.('.d1d-dag-controls, .d1d-node')) return;
        dragging = true;
        dragStartX = ev.clientX;
        dragStartY = ev.clientY;
        dragOriginX = transform.x;
        dragOriginY = transform.y;
        viewport.classList.add('is-panning');
      });

      const onMouseMove = (ev: MouseEvent): void => {
        if (!dragging) return;
        transform = {
          ...transform,
          x: dragOriginX + (ev.clientX - dragStartX),
          y: dragOriginY + (ev.clientY - dragStartY),
        };
        applyWorldTransform();
      };
      const onMouseUp = (): void => {
        if (!dragging) return;
        dragging = false;
        viewport.classList.remove('is-panning');
      };
      viewport.addEventListener('mousemove', onMouseMove);
      viewport.addEventListener('mouseup', onMouseUp);
      viewport.addEventListener('mouseleave', onMouseUp);

      viewport.addEventListener(
        'wheel',
        (ev) => {
          ev.preventDefault();
          const rect = viewport.getBoundingClientRect();
          const factor = ev.deltaY < 0 ? 1.12 : 0.89;
          transform = zoomAroundPoint(
            transform,
            transform.scale * factor,
            ev.clientX - rect.left,
            ev.clientY - rect.top,
          );
          applyWorldTransform();
        },
        { passive: false },
      );

      viewport.addEventListener(
        'touchstart',
        (ev) => {
          if ((ev.target as Element)?.closest?.('.d1d-dag-controls')) return;
          if (ev.touches.length === 1) {
            dragging = true;
            dragStartX = ev.touches[0]!.clientX;
            dragStartY = ev.touches[0]!.clientY;
            dragOriginX = transform.x;
            dragOriginY = transform.y;
          } else if (ev.touches.length === 2) {
            dragging = false;
            const dx = ev.touches[1]!.clientX - ev.touches[0]!.clientX;
            const dy = ev.touches[1]!.clientY - ev.touches[0]!.clientY;
            pinchStartDist = Math.hypot(dx, dy) || 1;
            pinchStartScale = transform.scale;
          }
        },
        { passive: true },
      );

      viewport.addEventListener(
        'touchmove',
        (ev) => {
          if (ev.touches.length === 1 && dragging) {
            ev.preventDefault();
            transform = {
              ...transform,
              x: dragOriginX + (ev.touches[0]!.clientX - dragStartX),
              y: dragOriginY + (ev.touches[0]!.clientY - dragStartY),
            };
            applyWorldTransform();
          } else if (ev.touches.length === 2) {
            ev.preventDefault();
            const dx = ev.touches[1]!.clientX - ev.touches[0]!.clientX;
            const dy = ev.touches[1]!.clientY - ev.touches[0]!.clientY;
            const dist = Math.hypot(dx, dy);
            const rect = viewport.getBoundingClientRect();
            const midX = (ev.touches[0]!.clientX + ev.touches[1]!.clientX) / 2 - rect.left;
            const midY = (ev.touches[0]!.clientY + ev.touches[1]!.clientY) / 2 - rect.top;
            transform = zoomAroundPoint(
              transform,
              pinchStartScale * (dist / pinchStartDist),
              midX,
              midY,
            );
            applyWorldTransform();
          }
        },
        { passive: false },
      );

      viewport.addEventListener('touchend', () => {
        dragging = false;
      });

      const controls = document.createElement('div');
      controls.className = 'd1d-dag-controls';

      const mkBtn = (label: string, text: string, onClick: () => void): HTMLButtonElement => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fh-btn fh-btn--secondary';
        b.setAttribute('aria-label', label);
        b.title = label;
        b.textContent = text;
        b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          onClick();
        });
        return b;
      };

      const fitNow = (): void => {
        const vw = viewport.clientWidth || 640;
        const vh = viewport.clientHeight || 420;
        const minReadable = vw <= 520 ? 0.72 : 0.65;
        transform = fitTransform(layout.width, layout.height, vw, vh, minReadable);
        applyWorldTransform();
      };

      controls.append(
        mkBtn(t('dag.zoomOut'), '−', () => {
          const vw = viewport.clientWidth || 640;
          const vh = viewport.clientHeight || 420;
          transform = zoomAroundPoint(transform, clampScale(transform.scale * 0.82), vw / 2, vh / 2);
          applyWorldTransform();
        }),
        mkBtn(t('dag.zoomIn'), '+', () => {
          const vw = viewport.clientWidth || 640;
          const vh = viewport.clientHeight || 420;
          transform = zoomAroundPoint(transform, clampScale(transform.scale * 1.22), vw / 2, vh / 2);
          applyWorldTransform();
        }),
        mkBtn(t('dag.zoomReset'), t('dag.zoomReset'), fitNow),
      );

      viewport.append(svg, controls);
      graphHost.replaceChildren(viewport);

      if (needsInitialFit) {
        needsInitialFit = false;
        requestAnimationFrame(fitNow);
      } else {
        applyWorldTransform();
      }
    };

    const renderLayers = (): void => {
      if (!data || viewMode !== 'layers') {
        layersHost.hidden = true;
        return;
      }
      layersHost.hidden = false;
      const { ui, t } = currentCtx;
      const byId = new Map<string, DagNodeData>();
      for (const n of data.nodes) byId.set(n.id, n);
      const needle = searchText.trim().toLowerCase();

      ui.render(
        ui.html`
          <div class="d1d-layer-list">
            ${data.layers.map((layer) => {
              const items = layer.taskIds
                .map((id) => byId.get(id))
                .filter((n): n is DagNodeData => !!n && (!needle || n.title.toLowerCase().includes(needle)));
              if (needle && items.length === 0) return ui.nothing;
              const collapsed = collapsedLayers.has(layer.layer);
              return ui.html`
                <section class="d1d-layer-group">
                  <button
                    class="d1d-layer-header"
                    type="button"
                    aria-expanded=${String(!collapsed)}
                    @click=${() => {
                      if (collapsed) collapsedLayers.delete(layer.layer);
                      else collapsedLayers.add(layer.layer);
                      renderLayers();
                    }}
                  >
                    <span>${t('dag.layerHeading', { n: layer.layer + 1 })}</span>
                    <span class="d1d-banner-sub">${t('dag.layerCount', { count: items.length })}</span>
                  </button>
                  ${!collapsed
                    ? ui.html`
                        <div class="d1d-layer-items">
                          ${items.map((node) => {
                            const selected = node.id === selectedTaskId;
                            return ui.html`
                              <button
                                class=${selected ? 'd1d-layer-row is-selected' : 'd1d-layer-row'}
                                type="button"
                                data-layer-task-id=${node.id}
                                @click=${() => selectTask(node.id)}
                              >
                                <span class="d1d-layer-row-main">
                                  ${ui.renderTag({
                                    label: t(taskStatusKey(node.status)),
                                    tone: taskStatusTone(node.status, node.needsRecheck),
                                  })}
                                  <span class="d1d-layer-row-title">${node.title}</span>
                                </span>
                                <span class="d1d-layer-row-meta">
                                  ${node.needsRecheck
                                    ? ui.renderTag({ label: t('dag.recheckBadge'), tone: 'warn' })
                                    : ui.nothing}
                                  ${node.ready
                                    ? ui.renderTag({ label: t('dag.readyBadge'), tone: 'ok' })
                                    : ui.nothing}
                                  ${node.unsatisfied.length > 0
                                    ? ui.renderTag({
                                        label: `← ${node.unsatisfied.length}`,
                                        tone: 'err',
                                      })
                                    : ui.nothing}
                                  ${node.transitiveDownstream > 0
                                    ? ui.renderTag({
                                        label: `→ ${node.transitiveDownstream}`,
                                        tone: 'neutral',
                                      })
                                    : ui.nothing}
                                </span>
                              </button>
                            `;
                          })}
                        </div>
                      `
                    : ui.nothing}
                </section>
              `;
            })}
          </div>
        `,
        layersHost,
      );
    };

    const renderInspector = (): void => {
      const { ui, t } = currentCtx;
      if (!data || data.nodes.length === 0) {
        ui.render(ui.nothing, inspectorHost);
        return;
      }
      const node = selectedTaskId ? data.nodes.find((n) => n.id === selectedTaskId) ?? null : null;
      if (!node) {
        ui.render(
          ui.html`
            <h3 class="d1d-inspector-title">${t('dag.inspectorTitle')}</h3>
            <p class="d1d-banner-sub">${t('dag.inspectorPrompt')}</p>
          `,
          inspectorHost,
        );
        return;
      }

      ui.render(
        ui.html`
          <div class="d1d-inspector-head">
            <div>
              <h3 class="d1d-inspector-title">${node.title}</h3>
              <div class="d1d-toolbar-group" style="margin-top: 6px">
                ${ui.renderTag({
                  label: t(taskStatusKey(node.status)),
                  tone: taskStatusTone(node.status, node.needsRecheck),
                })}
                ${node.needsRecheck
                  ? ui.renderTag({ label: t('dag.recheckBadge'), tone: 'warn' })
                  : ui.nothing}
                ${node.ready
                  ? ui.renderTag({ label: t('dag.readyBadge'), tone: 'ok' })
                  : ui.nothing}
              </div>
            </div>
            <button
              class="fh-btn fh-btn--secondary d1d-btn-touch"
              type="button"
              data-d1d-open-task
              @click=${() => navigateToTaskDetail(node.id)}
            >
              ${t('dag.openTaskDetail')}
            </button>
          </div>

          <div>
            <p class="d1d-section-label">${t('dag.blockedByHeading')}</p>
            ${node.blockingChains.length > 0
              ? ui.html`
                  <div class="d1d-ref-list">
                    ${node.blockingChains.map(
                      (chain) => ui.html`
                        <div class="d1d-chain" data-d1d-blocking-chain>
                          ${chain.map(
                            (step, idx) => ui.html`
                              ${idx > 0 ? ui.html`<span>→</span>` : ui.nothing}
                              <button
                                class="d1d-chain-chip"
                                type="button"
                                @click=${() => selectTask(step.id)}
                              >
                                ${step.title} (${t(taskStatusKey(step.status))})
                              </button>
                            `,
                          )}
                        </div>
                      `,
                    )}
                  </div>
                `
              : ui.html`<div class="d1d-banner-sub">${t('dag.noBlockers')}</div>`}
          </div>

          <div>
            <p class="d1d-section-label">${t('dag.directPrereqsHeading')}</p>
            ${node.directPrerequisites.length > 0
              ? ui.html`
                  <div class="d1d-ref-list">
                    ${node.directPrerequisites.map(
                      (dep) => ui.html`
                        <div class="d1d-ref-row">
                          <button
                            class="d1d-ref-btn"
                            type="button"
                            @click=${() => selectTask(dep.id)}
                          >
                            ${ui.renderTag({
                              label: t(taskStatusKey(dep.status)),
                              tone: taskStatusTone(dep.status, dep.needsRecheck),
                            })}
                            <span>${dep.title}</span>
                          </button>
                          <button
                            class="fh-btn fh-btn--ghost"
                            type="button"
                            data-d1d-remove-edge=${`${dep.id}->${node.id}`}
                            @click=${() => void removeDependency(node.id, dep, node.title)}
                          >
                            ${t('dag.removeEdge')}
                          </button>
                        </div>
                      `,
                    )}
                  </div>
                `
              : ui.html`<div class="d1d-banner-sub">${t('dag.noPrereqs')}</div>`}
          </div>

          <div>
            <p class="d1d-section-label">
              ${t('dag.blocksHeading')}
              ${node.transitiveDownstream > 0
                ? ` · ${t('dag.blocksSummary', { count: node.transitiveDownstream })}`
                : ''}
            </p>
            ${node.downstream.length > 0
              ? ui.html`
                  <div class="d1d-ref-list">
                    ${node.downstream.map(
                      (down) => ui.html`
                        <div class="d1d-ref-row">
                          <button
                            class="d1d-ref-btn"
                            type="button"
                            @click=${() => selectTask(down.id)}
                          >
                            ${ui.renderTag({
                              label: t(taskStatusKey(down.status)),
                              tone: taskStatusTone(down.status, down.needsRecheck),
                            })}
                            <span>${down.title}</span>
                          </button>
                        </div>
                      `,
                    )}
                  </div>
                `
              : ui.html`<div class="d1d-banner-sub">${t('dag.noDownstream')}</div>`}
          </div>
        `,
        inspectorHost,
      );
    };

    const renderAll = (): void => {
      const { ui, t } = currentCtx;
      if (loading && !data) {
        workspaceEl.hidden = true;
        emptyHost.hidden = false;
        const el = document.createElement('div');
        el.className = 'iter-loading';
        el.textContent = t('shell.loading');
        emptyHost.replaceChildren(el);
        renderBanner();
        renderToolbar();
        return;
      }
      if (loadError) {
        workspaceEl.hidden = true;
        emptyHost.hidden = false;
        const empty = ui.createEmptyState({
          icon: ui.icon('failed'),
          title: t('shell.loadError', { message: loadError }),
          action: {
            label: t('shell.retry'),
            variant: 'secondary',
            onClick: () => void fetchDag(),
          },
        });
        emptyHost.replaceChildren(empty.el);
        renderBanner();
        renderToolbar();
        return;
      }
      if (!data || data.nodes.length === 0) {
        workspaceEl.hidden = true;
        emptyHost.hidden = false;
        const empty = ui.createEmptyState({
          icon: ui.icon('fork'),
          title: t('dag.emptyTitle'),
          description: t('dag.emptyDesc'),
        });
        emptyHost.replaceChildren(empty.el);
        renderBanner();
        renderToolbar();
        return;
      }

      emptyHost.hidden = true;
      workspaceEl.hidden = false;
      renderBanner();
      renderToolbar();
      renderGraph();
      renderLayers();
      renderInspector();
    };

    const fetchDag = async (): Promise<void> => {
      try {
        const res = (await currentCtx.sdk.call('ui.iteration.dag.get', {
          iterationId: currentCtx.iterationId,
        })) as DagResponse;
        if (disposed) return;
        data = res;
        loading = false;
        loadError = null;
        currentCtx.recordCursor(res.revision, res.latestSeq);

        if (!userPickedMode) {
          viewMode = res.summary.recommendListMode ? 'layers' : 'graph';
          if (res.summary.recommendListMode && res.layers.length > 4) {
            for (let i = 3; i < res.layers.length; i++) {
              collapsedLayers.add(res.layers[i]!.layer);
            }
          }
        }
        if (selectedTaskId && !res.nodes.some((n) => n.id === selectedTaskId)) {
          selectedTaskId = null;
        }
        if (!selectedTaskId) {
          const blockedNode = res.nodes.find((n) => n.blockingChains.length > 0);
          selectedTaskId = blockedNode?.id ?? res.nodes[0]?.id ?? null;
        }
        renderAll();
      } catch (err) {
        if (disposed) return;
        loading = false;
        loadError = err instanceof Error ? err.message : String(err);
        renderAll();
      }
    };

    const unsub = ctx.onPush(() => {
      void fetchDag();
    });

    renderAll();
    void fetchDag();

    return {
      update(nextCtx) {
        currentCtx = nextCtx;
        void fetchDag();
      },
      onLocaleChange() {
        renderAll();
      },
      dispose() {
        disposed = true;
        unsub();
      },
    };
  },
});
