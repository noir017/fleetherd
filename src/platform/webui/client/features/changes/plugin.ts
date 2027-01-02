import { definePlugin, type PluginContext, type WebuiPlugin } from '../../plugins/api.js';
import { createChangesToolPanel } from './changes-tool.js';
import { CommentDraftStore } from './comment-queue.js';
import { createDiffEditorPanel } from './diff-editor.js';
import { diffEditorTitle, openDiffEditor } from './diff-helpers.js';
import type { ChangesPluginDeps } from './types.js';

export const CHANGES_PLUGIN_ID = 'changes';
export const CHANGES_VIEW_ID = 'changes';
export const CHANGES_ACTIVITY_ORDER = 18;
export const DIFF_EDITOR_KIND = 'diff';

const EN_DICT: Record<string, string> = {
  'changes.openInEditor': 'Open diff in editor',
  'changes.noActiveTopic': 'Select a topic with a working directory to inspect changes.',
  'changes.prevHunk': 'Previous change (Shift+Alt+F5 / [)',
  'changes.nextHunk': 'Next change (Alt+F5 / ])',
  'changes.hunkCounter': '{current}/{total}',
  'changes.stageComment': 'Stage comment',
  'changes.stagedCount': '{count} staged',
  'changes.stagedTitle': 'Staged comments',
  'changes.sendMerged': 'Merge & send ({count})',
  'changes.clearStaged': 'Clear all',
  'changes.saveEdit': 'Save',
  'changes.deleteComment': 'Remove',
  'changes.mergedToMessage': 'Merged {count} comments into the message.',
  'changes.commentStaged': 'Comment staged ({count} pending).',
  'changes.summary': 'vs {base} · {count} files',
  'changes.prevFile': 'Prev',
  'changes.nextFile': 'Next',
  'changes.fileCounter': '{current} / {total} files',
  'changes.backToList': 'Files',
  'changes.commentHint': 'Added to composer below, chat stays visible',
  'changes.scopeAria': 'Changes scope',
  'changes.scopeTopic': 'This topic',
  'changes.scopeRepo': 'Repository',
  'changes.topicEmpty': 'No changed files in this topic yet',
  'changes.goToRepo': 'Repository',
  'changes.turnRunning': 'This turn is still running — changes will appear when it finishes',
  'changes.turnFallback': 'Turn {turn}',
  'changes.turnFilesOne': '1 file',
  'changes.turnFilesMany': '{count} files',
  'changes.rootCommitted': 'Committed',
  'changes.rootDeleted': 'Removed',
  'changes.locateTurn': 'Jump to message',
  'changes.readTurnsFailed': 'Could not read this topic’s changes.',
  'changes.turnsMore': 'More',
  'changes.openSubagentTopic': 'Open sub-agent topic: {title}',
};

const ZH_DICT: Record<string, string> = {
  'changes.openInEditor': '在编辑器中打开 diff',
  'changes.noActiveTopic': '选择一个带工作目录的话题以查看更改。',
  'changes.prevHunk': '上一个改动 (Shift+Alt+F5 / [)',
  'changes.nextHunk': '下一个改动 (Alt+F5 / ])',
  'changes.hunkCounter': '{current}/{total}',
  'changes.stageComment': '暂存评论',
  'changes.stagedCount': '待发送 {count}',
  'changes.stagedTitle': '已暂存评论',
  'changes.sendMerged': '合并发送 ({count})',
  'changes.clearStaged': '清空',
  'changes.saveEdit': '保存',
  'changes.deleteComment': '删除',
  'changes.mergedToMessage': '已合并 {count} 条评论写入输入框。',
  'changes.commentStaged': '已暂存评论（待发送 {count} 条）。',
  'changes.summary': '对比 {base} · {count} 个文件',
  'changes.prevFile': '上一个',
  'changes.nextFile': '下一个',
  'changes.fileCounter': '{current} / {total} 个文件',
  'changes.backToList': '返回',
  'changes.commentHint': '加到下方输入框，对话一直可见',
  'changes.scopeAria': '更改范围',
  'changes.scopeTopic': '本话题',
  'changes.scopeRepo': '仓库',
  'changes.topicEmpty': '这个话题还没有改动文件',
  'changes.goToRepo': '去仓库',
  'changes.turnRunning': '这一轮还在进行，结束后显示',
  'changes.turnFallback': '第 {turn} 轮',
  'changes.turnFilesOne': '1 个文件',
  'changes.turnFilesMany': '{count} 个文件',
  'changes.rootCommitted': '已提交',
  'changes.rootDeleted': '目录已删除',
  'changes.locateTurn': '定位到对话',
  'changes.readTurnsFailed': '无法读取本话题的更改记录。',
  'changes.turnsMore': '更多',
  'changes.openSubagentTopic': '打开子代理话题：{title}',
};

export function createChangesPlugin(deps: ChangesPluginDeps = {}): WebuiPlugin {
  return definePlugin({
    id: CHANGES_PLUGIN_ID,
    activate(ctx: PluginContext): void {
      ctx.i18n.add('en', EN_DICT);
      ctx.i18n.add('zh-CN', ZH_DICT);
      const commentQueue = ctx.subscriptions.add(new CommentDraftStore());

      ctx.views.register({
        id: CHANGES_VIEW_ID,
        title: ctx.i18n.t('git.title'),
        icon: 'git',
        part: 'secondary',
        component: () => createChangesToolPanel(ctx, deps, commentQueue),
      });
      ctx.activity.register({
        id: CHANGES_VIEW_ID,
        title: ctx.i18n.t('git.title'),
        icon: 'git',
        view: CHANGES_VIEW_ID,
        order: CHANGES_ACTIVITY_ORDER,
      });

      ctx.editors.register({
        kind: DIFF_EDITOR_KIND,
        title: (input) => diffEditorTitle(input, ctx.i18n.t('git.title')),
        component: () => createDiffEditorPanel(ctx, deps, commentQueue),
      });

      ctx.commands.register('changes.openDiff', (input: unknown) => {
        openDiffEditor(ctx, input);
      });
    },
  });
}
