import { t as tr } from '../i18n/index.js';
import type { PluginContext } from '../plugins/api.js';
import { apiRefusal } from './api.js';

/** `GET /api/models?agent=` — the daemon's ModelPickerList, as much of it as a form reads. */
interface AgentModelsResponse {
  readonly ok: boolean;
  readonly reason?: string;
  readonly options?: readonly { readonly value: string; readonly name?: string }[];
  readonly text?: string;
}

/** An agent's models for a form's model field: its ids with their names, or why there are none. */
export type AgentModelChoices =
  | { readonly ok: true; readonly options: readonly { readonly value: string; readonly name: string }[] }
  | { readonly ok: false; readonly text: string };

/** The daemon's own sentence for what it refused; otherwise that it could not be reached. */
export function failureText(err: unknown): string {
  return apiRefusal(err) ?? tr('common.reachDaemonWithErr', { err: err instanceof Error ? err.message : String(err) });
}

/**
 * The models an agent offers, asked once per agent while the page lives: the daemon starts a session
 * of that agent to read them. A failure is not kept, so the next ask tries again; "no model list" is
 * the agent's answer and is.
 */
export class AgentModels {
  private readonly _asked = new Map<string, Promise<AgentModelChoices>>();

  constructor(private readonly _api: PluginContext['api']) {}

  choices(agent: string): Promise<AgentModelChoices> {
    const known = this._asked.get(agent);
    if (known) return known;
    const asking = this._api.get<AgentModelsResponse>(`/api/models?agent=${encodeURIComponent(agent)}`).then(
      (res): AgentModelChoices => {
        if (res.ok && res.options) {
          return { ok: true, options: res.options.map((o) => ({ value: o.value, name: o.name ?? o.value })) };
        }
        if (res.reason !== 'none') this._asked.delete(agent);
        return { ok: false, text: res.text || tr('common.didNotWork') };
      },
      (err: unknown): AgentModelChoices => {
        this._asked.delete(agent);
        return { ok: false, text: failureText(err) };
      },
    );
    this._asked.set(agent, asking);
    return asking;
  }
}
