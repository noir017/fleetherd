import type { HistoryPanel, HistoryPanelHit, HistoryPanelPage } from '../../workbench.js';
import { drawnRead, type WebHistoryRead } from '../message-html.js';
import type { PanelHost } from './host.js';

export class RoomHistoryPanel {
  /** The conversation library, for the history page — see `useHistoryPanel`. */
  private historyPanel: HistoryPanel | null = null;

  constructor(private readonly host: PanelHost) {}

  /**
   * Accept the conversation library, for the history page.
   *
   * A facade like the panels above, and read-only: the library is written as
   * turns happen, and nothing the page sends adds, changes or deletes a row. A topic cleared from
   * the switcher is still in here — that is the point of the page — but the only way back into one
   * is a topic this instance still lists, which `session.topic` carries.
   */
  useHistoryPanel(panel: HistoryPanel): void {
    this.historyPanel = panel;
  }

  /** One page of every conversation the library holds. `enabled: false` when the daemon has none. */
  historyPage(opts: { before?: string; limit?: number } = {}): HistoryPanelPage {
    if (!this.historyPanel) return { enabled: false, sessions: [] };
    return this.historyPanel.list(opts);
  }

  /** Keyword matches across the library. */
  historySearch(query: string): { enabled: boolean; hits: HistoryPanelHit[]; more?: boolean } {
    if (!this.historyPanel) return { enabled: false, hits: [] };
    return { enabled: true, ...this.historyPanel.search(query) };
  }

  /**
   * One conversation whole, drawn as a topic is (`historyMessages`). The store's own sentence is
   * thrown for an id that names none.
   */
  historyRead(id: number): WebHistoryRead {
    return drawnRead(this.library().read(id));
  }

  /** The same for what was said in a topic, whether or not it is still listed; undefined when nothing was recorded there. */
  historyReadTopic(topicId: string): WebHistoryRead | undefined {
    const read = this.library().readTopic(this.host.conversation(topicId));
    return read && drawnRead(read);
  }

  hasHistory(): boolean {
    return this.historyPanel !== null;
  }

  private library(): HistoryPanel {
    if (!this.historyPanel) throw new Error('the conversation library is not enabled in this daemon');
    return this.historyPanel;
  }
}
