import {
  isManagedTopicControlActor,
  type ManagedPluginPauseState,
  type ManagedTopicControlAction,
  type ManagedTopicControlStatus,
} from '../../core/managed-topic-control.js';
import { StateFile } from '../../platform/state-file.js';
import type { ButtonSpec } from '../../platform/adapter.js';
import type { ManagedTopicRole } from '../conversation-store.js';

export const PLUGIN_TOPIC_CONTROL_PREFIX = 'ptc:' as const;

export type ControlButtonAction = ManagedTopicControlAction | 'pause-all' | 'resume-all';

const CONTROL_BUTTON_ACTIONS = new Set<string>([
  'pause',
  'resume',
  'takeover',
  'handback',
  'terminate',
  'pause-all',
  'resume-all',
]);

interface PauseStoreFile {
  version: 1;
  plugins: Record<string, ManagedPluginPauseState>;
}

function validatePauseState(v: unknown): ManagedPluginPauseState | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as {
    paused?: unknown;
    pausedBy?: unknown;
    updatedAt?: unknown;
    updatedBy?: unknown;
    reason?: unknown;
  };
  if (typeof o.paused !== 'boolean') return undefined;
  if (typeof o.updatedAt !== 'number' || !Number.isFinite(o.updatedAt)) return undefined;
  if (!isManagedTopicControlActor(o.updatedBy)) return undefined;
  const pausedBy = o.paused && isManagedTopicControlActor(o.pausedBy) ? o.pausedBy : undefined;
  const reason = typeof o.reason === 'string' && o.reason ? o.reason : undefined;
  return {
    paused: o.paused,
    ...(pausedBy ? { pausedBy } : {}),
    updatedAt: o.updatedAt,
    updatedBy: o.updatedBy,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Persistent plugin-wide pause-all state (`<configDir>/plugin-topics-control.json`).
 * Written immediately on change so gateway restarts preserve pause-all and who set it.
 */
export class PluginPauseStore {
  private readonly states = new Map<string, ManagedPluginPauseState>();
  private readonly file: StateFile | undefined;

  constructor(filePath?: string) {
    if (!filePath) return;
    this.file = new StateFile(filePath, {
      tag: 'plugin-topics-control',
      unsaved: 'plugin pause-all changes are not saved',
      lost: 'plugin pause-all state fell back to active',
    });
    const loaded = this.file.read();
    if ('missing' in loaded) return;
    if ('damage' in loaded) {
      this.file.recover(loaded.damage, () => this.flush());
      return;
    }
    const rawPlugins = loaded.data.plugins;
    if (!rawPlugins || typeof rawPlugins !== 'object' || Array.isArray(rawPlugins)) {
      this.file.recover('it has no plugins map', () => this.flush());
      return;
    }
    for (const [pluginId, raw] of Object.entries(rawPlugins as Record<string, unknown>)) {
      if (!pluginId) continue;
      const valid = validatePauseState(raw);
      if (valid) this.states.set(pluginId, valid);
    }
  }

  get(pluginId: string): ManagedPluginPauseState | undefined {
    return this.states.get(pluginId);
  }

  isPaused(pluginId: string): boolean {
    return this.states.get(pluginId)?.paused === true;
  }

  set(pluginId: string, state: ManagedPluginPauseState): void {
    this.states.set(pluginId, state);
    this.flush();
  }

  private flush(): void {
    if (!this.file) return;
    const plugins: Record<string, ManagedPluginPauseState> = {};
    for (const [pluginId, state] of this.states.entries()) {
      plugins[pluginId] = state;
    }
    const payload: PauseStoreFile = { version: 1, plugins };
    try {
      this.file.write(`${JSON.stringify(payload, null, 2)}\n`);
    } catch (e) {
      console.warn('[plugin-topics-control] could not save pause state:', e instanceof Error ? e.message : e);
    }
  }
}

const STATUS_LABELS: Record<ManagedTopicControlStatus, string> = {
  active: 'Active',
  paused: 'Paused',
  taken_over: 'Taken over',
  terminated: 'Terminated',
};

export interface ControlCardView {
  readonly text: string;
  readonly buttons: ButtonSpec[];
}

/**
 * Build a minimal human control button card using existing gateway `ButtonSpec` styles.
 * Works identically whether the owning plugin is online or offline.
 */
export function buildControlCard(opts: {
  topicId: string;
  key: string;
  role: ManagedTopicRole;
  status: ManagedTopicControlStatus;
  pausedAll: boolean;
  title?: string;
  note?: string;
}): ControlCardView {
  const label = opts.title?.trim() || opts.key;
  const suffix = opts.pausedAll && opts.status !== 'terminated' ? ' (All paused)' : '';
  const lines = [`Control · ${label} — ${STATUS_LABELS[opts.status]}${suffix}`];
  if (opts.note) lines.push(opts.note);

  const btn = (action: ControlButtonAction, text: string, style: ButtonSpec['style']): ButtonSpec => ({
    id: `${PLUGIN_TOPIC_CONTROL_PREFIX}${opts.topicId}:${action}`,
    label: text,
    style,
  });

  const buttons: ButtonSpec[] = [];
  if (opts.status === 'active') {
    buttons.push(
      btn('pause', 'Pause', 'secondary'),
      btn('takeover', 'Take over', 'primary'),
      btn('terminate', 'Terminate', 'danger')
    );
  } else if (opts.status === 'paused') {
    buttons.push(
      btn('resume', 'Resume', 'primary'),
      btn('takeover', 'Take over', 'secondary'),
      btn('terminate', 'Terminate', 'danger')
    );
  } else if (opts.status === 'taken_over') {
    buttons.push(
      btn('handback', 'Hand back', 'primary'),
      btn('terminate', 'Terminate', 'danger')
    );
  }

  if (opts.role === 'primary' && opts.status !== 'terminated') {
    buttons.push(
      opts.pausedAll
        ? btn('resume-all', 'Resume all', 'primary')
        : btn('pause-all', 'Pause all', 'danger')
    );
  }

  return { text: lines.join('\n'), buttons };
}

/** Parse `ptc:<topicId>:<action>` using `lastIndexOf(':')` because topicIds contain colons. */
export function parseControlButtonId(
  buttonId: string
): { topicId: string; action: ControlButtonAction } | undefined {
  if (!buttonId.startsWith(PLUGIN_TOPIC_CONTROL_PREFIX)) return undefined;
  const rest = buttonId.slice(PLUGIN_TOPIC_CONTROL_PREFIX.length);
  const sep = rest.lastIndexOf(':');
  if (sep <= 0) return undefined;
  const topicId = rest.slice(0, sep);
  const action = rest.slice(sep + 1);
  if (!CONTROL_BUTTON_ACTIONS.has(action)) return undefined;
  return { topicId, action: action as ControlButtonAction };
}
