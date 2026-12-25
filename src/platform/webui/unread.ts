/**
 * Whether a message is news in its topic: counted unread, and moving the topic up the list. The
 * harness may compact while nobody is there (claude-agent-acp's idle compaction), and that line says
 * nothing the person has to read; nor does a scheduled run's result its task tells nobody of
 * (`WebMessage.quiet`). The room and the page both count, so both ask here.
 */
export function countsAsNews(msg: { readonly kind?: string; readonly quiet?: boolean }): boolean {
  return msg.kind !== 'compaction' && msg.quiet !== true;
}
