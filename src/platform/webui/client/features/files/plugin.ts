import { definePlugin, type PluginContext, type WebuiPlugin } from '../../plugins/api.js';
import { createFileEditorPanel } from './file-editor.js';
import { createFilesToolPanel } from './files-tool.js';
import { fileEditorTitle, isFileEditorInput, isFilesFeatureEnabled, keyOfInput, resolveTopicInput } from './helpers.js';
import { FILES_I18N_EN, FILES_I18N_ZH } from './i18n.js';
import { FileTabStore } from './tab-store.js';
import type { FileEditorInput, FilesPluginDeps, RevealInTreeRequest } from './types.js';

export const FILES_PLUGIN_ID = 'files';
export const FILES_VIEW_ID = 'files';
/** The active topic's own directory, at the right; opened by the button beside the transcript (topic/editor/quick-tools.ts). */
export const PROJECT_FILES_VIEW_ID = 'project-files';
export const FILES_ACTIVITY_ORDER = 15;
export const FILE_EDITOR_KIND = 'file';

function isRevealRequest(value: unknown): value is RevealInTreeRequest {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.host === 'string' && v.host.length > 0 && typeof v.path === 'string' && v.path.length > 0;
}

export function createFilesPlugin(deps: FilesPluginDeps = {}): WebuiPlugin {
  return definePlugin({
    id: FILES_PLUGIN_ID,
    activate(ctx: PluginContext): void {
      ctx.i18n.add('en', FILES_I18N_EN);
      ctx.i18n.add('zh-CN', FILES_I18N_ZH);
      const tabStore = ctx.subscriptions.add(new FileTabStore());

      // Security invariant 9: with files.enabled off there is no view and no button.
      const enabled = (): boolean => isFilesFeatureEnabled(deps);
      ctx.views.register({
        id: FILES_VIEW_ID,
        title: ctx.i18n.t('files.title'),
        icon: 'folder',
        part: 'sidebar',
        when: enabled,
        component: () => createFilesToolPanel(ctx, deps, tabStore),
      });
      ctx.views.register({
        id: PROJECT_FILES_VIEW_ID,
        title: ctx.i18n.t('quick.files'),
        icon: 'folder',
        part: 'secondary',
        when: enabled,
        ownButton: true,
        component: () => createFilesToolPanel(ctx, deps, tabStore, true),
      });
      if (enabled()) {
        ctx.activity.register({
          id: FILES_VIEW_ID,
          title: ctx.i18n.t('files.title'),
          icon: 'folder',
          view: FILES_VIEW_ID,
          order: FILES_ACTIVITY_ORDER,
        });
      }

      ctx.editors.register({
        kind: FILE_EDITOR_KIND,
        title: (input) => fileEditorTitle(input, ctx.i18n.t('files.title')),
        component: () => createFileEditorPanel(ctx, deps, tabStore),
      });

      // Callers that know only a topic and a path (the changes tool, a chat link) open through
      // here: the topic list turns that into a machine + absolute path when it can, so the tab is
      // the same one the file window opens for that file.
      ctx.commands.register('files.openFile', (input: unknown) => {
        if (!enabled() || !isFileEditorInput(input)) return;
        const resolved: FileEditorInput = resolveTopicInput(input, ctx.topics.list()) ?? input;
        tabStore.openOrFocus(resolved, (next) => ctx.editors.open(FILE_EDITOR_KIND, next));
      });

      ctx.commands.register(
        'files.revealInTree',
        (input?: unknown) => {
          if (!enabled()) return;
          const active = tabStore.getActive()?.input;
          const target: RevealInTreeRequest | null = isRevealRequest(input)
            ? input
            : active?.host
              ? { host: active.host, path: active.path }
              : null;
          if (target) {
            tabStore.requestReveal({
              host: target.host,
              path: target.path,
              ...(target.enter === true ? { enter: true } : {}),
            });
          }
        },
        { title: ctx.i18n.t('files.revealInTree') },
      );

      ctx.commands.register(
        'files.closeFile',
        async (input?: unknown) => {
          if (!enabled()) return false;
          const key = isFileEditorInput(input)
            ? keyOfInput(input)
            : typeof input === 'string' && input
              ? input
              : tabStore.getActive()?.key;
          if (!key) return false;
          return tabStore.requestClose(key);
        },
        { title: ctx.i18n.t('files.closeTab') },
      );
    },
  });
}
