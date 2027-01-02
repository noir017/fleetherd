import type { StatusOption } from '../../../types.js';
import type {
  ModelPicker,
  ModelPickerList,
  ModelPickerResult,
  SessionOptionList,
  SessionOptionPeek,
  SessionOptionPicker,
  SessionOptionResult,
} from '../../workbench.js';
import { UNOPENED_TOPIC, type PanelHost } from './host.js';

export class RoomOptionPanel {
  /** The model switch for a topic's conversation — see `useModelPicker`. */
  private modelPicker: ModelPicker | null = null;
  /** The agent's own settings for a topic's conversation — see `useOptionPicker`. */
  private optionPicker: SessionOptionPicker | null = null;

  constructor(private readonly host: PanelHost) {}

  /**
   * Accept the daemon's model switch: what a topic's conversation can switch to, and the switch,
   * which is `/model`'s (ConversationRegistry.modelPickerForRef / chooseModelForRef).
   */
  useModelPicker(picker: ModelPicker): void {
    this.modelPicker = picker;
  }

  /** What a topic can switch its model to, or why not. */
  async models(topic: string): Promise<ModelPickerList | { ok: false; reason: 'off'; text: string }> {
    if (!this.modelPicker) return { ok: false, reason: 'off', text: 'This daemon offers no model switch.' };
    if (!this.host.topics.has(topic)) return { ok: false, reason: 'off', text: 'No such topic.' };
    return this.modelPicker.list(this.host.conversation(topic));
  }

  /** What an agent can be given as a model, for the task page, which names an agent rather than a topic. */
  async modelsForAgent(agent: string): Promise<ModelPickerList | { ok: false; reason: 'off'; text: string }> {
    if (!this.modelPicker) return { ok: false, reason: 'off', text: 'This daemon offers no model switch.' };
    return this.modelPicker.listForAgent(agent);
  }

  /** Switch a topic's model, as `/model <id>` would. */
  async chooseModel(topic: string, value: string): Promise<ModelPickerResult> {
    if (!this.modelPicker) return { ok: false, text: 'This daemon offers no model switch.' };
    if (!this.host.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.modelPicker.choose(this.host.conversation(topic), value);
  }

  /** Accept the daemon's switch for the agent's own settings (ConversationRegistry.optionsForRef …). */
  useOptionPicker(picker: SessionOptionPicker): void {
    this.optionPicker = picker;
  }

  /**
   * Which of the agent's own settings to draw for a topic that has no status yet, without starting
   * its agent. Empty, never an error: a status line that has nothing extra to show shows nothing.
   */
  async optionStatus(topic: string, agent?: string): Promise<SessionOptionPeek | { options: StatusOption[] }> {
    if (!this.optionPicker) return { options: [] };
    if (!topic) return agent ? this.optionPicker.peek(this.host.conversation(UNOPENED_TOPIC), agent) : { options: [] };
    if (!this.host.topics.has(topic)) return { options: [] };
    return this.optionPicker.peek(this.host.conversation(topic));
  }

  /** A topic's settings with their choices, or why not. Starts a cold agent, as the model list does. */
  async options(topic: string): Promise<SessionOptionList | { ok: false; reason: 'off'; text: string }> {
    if (!this.optionPicker) return { ok: false, reason: 'off', text: 'This daemon offers no setting switch.' };
    if (!this.host.topics.has(topic)) return { ok: false, reason: 'off', text: 'No such topic.' };
    return this.optionPicker.list(this.host.conversation(topic));
  }

  /** Set one of a topic's settings. A refusal is the agent's own sentence. */
  async chooseOption(topic: string, id: string, value: string): Promise<SessionOptionResult> {
    if (!this.optionPicker) return { ok: false, text: 'This daemon offers no setting switch.' };
    if (!this.host.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.optionPicker.choose(this.host.conversation(topic), id, value);
  }
}
