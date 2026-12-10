export {
  FILES_PLUGIN_ID,
  FILES_VIEW_ID,
  FILE_EDITOR_KIND,
  createFilesPlugin,
} from './plugin.js';
export {
  ancestorDirs,
  fileEditorTitle,
  fileTabKey,
  fromEditorDoc,
  keyOfInput,
  LOCAL_HOST,
  normalizePathSlashes,
  relativePath,
  resolveTopicInput,
  toEditorDoc,
} from './helpers.js';
export { FileTabStore, type FileTabRecord, type OpenOrFocusResult } from './tab-store.js';
export type { FileEditorInput, FilesPluginDeps, FileTreeItemData, RevealInTreeRequest } from './types.js';
