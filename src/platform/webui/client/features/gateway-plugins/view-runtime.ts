import { createPluginUiRuntime } from '../../plugin-ui/index.js';
import type { OverlayManager } from '../../services/overlays.js';
import { asViewDefinition, type ViewDefinition } from './view-bridge.js';

export type ViewModuleImporter = (url: string) => Promise<unknown>;

export interface ViewRuntimeOptions {
  readonly doc: Document;
  readonly win: Window;
  readonly overlays?: OverlayManager;
  readonly importModule?: ViewModuleImporter;
}

/**
 * Plugin view code on this page: each module and stylesheet loaded once by its content-hashed address
 * (the browser keeps the file for good, the page keeps the module for its life), and the page's own
 * component runtime put where the SDK's `requireUI()` looks, before the first view module runs.
 */
export class PluginViewRuntime {
  private readonly _modules = new Map<string, Promise<ViewDefinition>>();
  private readonly _styles = new Map<string, { readonly link: HTMLLinkElement; readonly ready: Promise<void> }>();
  private readonly _importModule: ViewModuleImporter;
  private _uiInstalled = false;

  constructor(private readonly _opts: ViewRuntimeOptions) {
    this._importModule = _opts.importModule ?? ((url) => import(/* @vite-ignore */ url) as Promise<unknown>);
  }

  resolve(path: string): string {
    const base = this._opts.doc.baseURI || this._opts.win.location?.href || 'http://localhost/';
    return new URL(path, base).href;
  }

  module(path: string): Promise<ViewDefinition> {
    const url = this.resolve(path);
    let pending = this._modules.get(url);
    if (!pending) {
      this._installUi();
      pending = this._importModule(url).then((mod) => {
        const def = asViewDefinition(mod);
        if (!def) throw new Error('The view module has no defineView(...) default export.');
        return def;
      });
      // A failed import is not kept: the next open tries the file again.
      pending.catch(() => {
        if (this._modules.get(url) === pending) this._modules.delete(url);
      });
      this._modules.set(url, pending);
    }
    return pending;
  }

  /** The plugin's stylesheet, linked once; an older one of the same plugin is taken out once this one is in. */
  style(plugin: string, path: string): Promise<void> {
    const url = this.resolve(path);
    const kept = this._styles.get(url);
    if (kept) return kept.ready;
    const { doc } = this._opts;
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = url;
    link.dataset.gwpViewStyle = plugin;
    const ready = new Promise<void>((resolve) => {
      link.addEventListener('load', () => resolve(), { once: true });
      link.addEventListener('error', () => resolve(), { once: true });
    });
    doc.head.appendChild(link);
    this._styles.set(url, { link, ready });
    void ready.then(() => {
      for (const [other, entry] of this._styles) {
        if (other !== url && entry.link.dataset.gwpViewStyle === plugin) {
          entry.link.remove();
          this._styles.delete(other);
        }
      }
    });
    return ready;
  }

  private _installUi(): void {
    if (this._uiInstalled) return;
    this._uiInstalled = true;
    const win = this._opts.win as Window & { __FLEETHERD_UI__?: unknown };
    win.__FLEETHERD_UI__ ??= createPluginUiRuntime(win as Window & typeof globalThis, this._opts.doc, this._opts.overlays);
  }
}
