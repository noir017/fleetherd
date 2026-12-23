import type {
  FileGitStatus,
  FilesPanelEntry,
  FilesPanelFile,
  FilesPanelKind,
} from '../../../../workbench.js';
import type { CodeViewApi } from '../../../codeview/app.js';
import type { TopicToolContribution } from '../../plugins/api.js';
import type { ApiClient } from '../../services/api.js';
import type { OverlayManager } from '../../services/overlays.js';

export type FeaturePanelComponent = ReturnType<TopicToolContribution['component']>;
export type FeaturePanelInitContext = Parameters<FeaturePanelComponent['init']>[1];
export type FeaturePanelRef = FeaturePanelInitContext['api'];

export interface FilesHttpResult {
  readonly ok: boolean;
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/** Which machine a request is aimed at: a topic (its agent's machine, relative paths against its cwd) or a machine. */
export type FilesSelector = { readonly topic: string } | { readonly host: string };

/**
 * What a file tab holds. A tab opened from the file window knows its machine and absolute path;
 * a caller that only knows a topic (the changes tool, a chat link, a tab saved before machines
 * existed) gives `topicId` and a path, and the read's answer supplies the machine.
 */
export interface FileEditorInput {
  /** `local` or a configured host id. */
  readonly host?: string;
  readonly path: string;
  readonly topicId?: string;
  readonly name?: string;
  readonly root?: string;
  readonly rel?: string;
}

export interface RevealInTreeRequest {
  readonly host: string;
  readonly path: string;
  /** `path` is a folder to go into, not an entry to show in its folder. */
  readonly enter?: boolean;
}

/** An agent a new topic can start with: the machine it runs on and its own folder, as configured. */
export interface TopicAgentPlace {
  readonly id: string;
  /** `local` or a configured host id. */
  readonly host: string;
  readonly root: string;
}

/** Sends one file as a request's body, saying how much has gone. Rejects when it could not be sent. */
export type UploadTransport = (
  url: string,
  file: File,
  onProgress: (loaded: number) => void,
  signal: AbortSignal,
) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;

export interface FileTreeItemData {
  readonly path: string;
  readonly name: string;
  readonly dir: boolean;
  readonly gitStatus?: FileGitStatus;
  /** The `..` row. */
  readonly up?: boolean;
}

/** One directory as the daemon listed it, keyed by machine + absolute path. */
export interface FilesDirListing {
  readonly host: string;
  readonly path: string;
  readonly root: string;
  /** Absent at the edge of reach. */
  readonly parent?: string;
  readonly entries: readonly FilesPanelEntry[];
}

export interface FilesNotice {
  readonly text: string;
  readonly tone: 'info' | 'ok' | 'warn' | 'err';
}

export interface FilesPluginDeps {
  /** Security invariant 9: off by default; must mirror platforms.<id>.files.enabled. */
  readonly filesEnabled?: boolean | (() => boolean);
  /** Whether the terminal pane exists (platforms.<id>.terminal.enabled); read from the boot config when absent. */
  readonly terminalEnabled?: boolean | (() => boolean);
  /** Phone layout; the shell's `data-wb-mode="mobile"` around the view when absent. */
  readonly narrow?: () => boolean;
  readonly api?: Pick<ApiClient, 'get' | 'post'>;
  readonly fetchFn?: typeof fetch;
  readonly codeView?: () => Promise<CodeViewApi | null>;
  readonly codeBlocks?: (root: Element) => void;
  readonly overlays?: OverlayManager;
  readonly doc?: Document;
  readonly copyText?: (text: string) => Promise<boolean>;
  /** The agents a new topic can start with, the preferred first; null when there is only one. */
  readonly topicAgents?: () => readonly TopicAgentPlace[] | null;
  /** Absent: no "new topic here". */
  readonly openTopicAt?: (at: { readonly agent?: string; readonly cwd: string }) => void;
  /** On a phone the file window covers the message box: bring the topic back in front. */
  readonly showComposer?: () => void;
  readonly upload?: UploadTransport;
  readonly pickFiles?: (onPick: (files: readonly File[]) => void) => void;
  readonly saveUrl?: (url: string) => void;
  readonly now?: () => number;
}

export interface FileVersionBase {
  readonly mtimeMs: number;
  readonly size: number;
}

export type PartialFilesPanelFile = Partial<FilesPanelFile>;
export type { FilesPanelKind };
