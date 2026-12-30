import type { UiSegmentedController } from 'fleetherd-webview-sdk';
import { withLocale } from './i18n.js';
import type { TabContext, TabHandle } from './types.js';

export interface Segment {
  readonly id: string;
  readonly labelKey: string;
  /** Loaded when first shown, so what a tab rarely shows costs nothing until then. */
  readonly load: () => Promise<{ mount(ctx: TabContext): TabHandle | Promise<TabHandle> }>;
}

/** A tab made of a few parts, one shown at a time, chosen at its top. */
export function mountSegments(ctx: TabContext, segments: readonly Segment[]): TabHandle {
  let cur = ctx;
  let active = segments.find((s) => s.id === ctx.route.params?.part)?.id ?? segments[0]!.id;
  let handle: TabHandle | null = null;
  let seq = 0;
  const bar = document.createElement('div');
  bar.className = 'iter-seg';
  const body = document.createElement('div');
  body.className = 'iter-seg-body';
  ctx.container.replaceChildren(bar, body);
  let seg: UiSegmentedController | null = null;

  const drawBar = (): void => {
    seg?.dispose();
    seg = cur.ui.createSegmented({
      kind: 'nav',
      value: active,
      ariaLabel: cur.t('it.parts'),
      options: segments.map((s) => ({ value: s.id, label: cur.t(s.labelKey) })),
      onChange: (id) => show(id),
    });
    bar.replaceChildren(seg.el);
  };

  const show = async (id: string): Promise<void> => {
    active = id;
    const mine = ++seq;
    handle?.dispose();
    handle = null;
    body.replaceChildren(Object.assign(document.createElement('div'), { className: 'iter-loading', textContent: cur.t('it.loading') }));
    const def = segments.find((s) => s.id === id)!;
    const mod = await def.load();
    if (mine !== seq) return;
    body.replaceChildren();
    const h = await mod.mount({ ...cur, container: body });
    if (mine !== seq) h.dispose();
    else handle = h;
  };

  drawBar();
  void show(active);
  return {
    update(next) {
      cur = next;
      const part = next.route.params?.part;
      if (part && part !== active && segments.some((s) => s.id === part)) {
        seg?.setValue(part);
        void show(part);
        return;
      }
      void handle?.update?.({ ...next, container: body });
    },
    onLocaleChange(locale) {
      cur = withLocale(cur, locale);
      drawBar();
      handle?.onLocaleChange?.(locale);
    },
    dispose() {
      seq++;
      handle?.dispose();
      seg?.dispose();
    },
  };
}
