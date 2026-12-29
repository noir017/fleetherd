import type { ElicitField, FormValues } from '../../../../../../types.js';
import { addDisposableListener } from '../../../base/dom.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import '../../../components/dropdown/index.js';
import type { FhDropdownElement } from '../../../components/dropdown/index.js';
import { setWorkdirMarkup } from '../../../components/workdirpicker/index.js';
import { t as tr, type MessageKey } from '../../../i18n/index.js';
import { post } from '../../../services/api.js';
import { leftInFormHtml, type Raw } from './ask-form-markup.js';
import type { TranscriptMessage } from './types.js';

/**
 * What the person has typed so far into the forms of a log (ask-form-markup.ts). The log is redrawn
 * from markup: a redraw goes around a form whose own markup is the same, and a form drawn anew is
 * filled in from its draft. A form the agent took back keeps what was typed on its card, from here too.
 */

const FORM = 'form.ask-form';
const POST_LIMIT_MS = 15_000;
/** How long the buttons wait for the card to change once the gateway has the click. */
export const TAKEN_MS = 8_000;

function readValues(fields: readonly ElicitField[], raw: readonly Raw[]): { values: FormValues; wrong: Map<number, MessageKey> } {
  const wrong = new Map<number, MessageKey>();
  const values = fields.flatMap((f, i): Array<[string, FormValues[string]]> => {
    const v = raw[i] ?? '';
    if (typeof v === 'boolean') return [[f.key, v]];
    if (v === '') {
      if (f.required) wrong.set(i, 'msg.askFormRequired');
      return [];
    }
    if (f.kind === 'choice') return [[f.key, f.options[Number(v)]!.value]];
    if (f.kind !== 'number') return [[f.key, v]];
    // A Chinese keyboard's digits are full-width. Range and length are the daemon's to check (AskCard.problem).
    const digits = v.normalize('NFKC').trim();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(digits)) return [[f.key, Number(digits)]];
    wrong.set(i, 'msg.askFormNumber');
    return [];
  });
  return { values: Object.fromEntries(values), wrong };
}

interface Sending {
  readonly by: 'submit' | 'cancel';
  /** The gateway answered the request. */
  taken: boolean;
  /** The message came again since the button was pressed. */
  redrawn: boolean;
}

export interface AskFormDraft {
  readonly topic: string;
  /** The form's own markup: the same form asked again after a restart is known by it. */
  readonly html: string;
  raw: readonly Raw[];
  /** Where the person was typing. */
  at?: { readonly field: number; readonly start: number | null; readonly end: number | null };
  sending?: Sending;
  failed?: boolean;
  /** Its gateway is gone, so nothing can take it; the same form asked again takes it over. */
  orphan?: boolean;
}

/** By topic and message key. In memory only, never sent, cached or logged: a password may be among what is typed. */
export type AskFormDrafts = Map<string, AskFormDraft>;

export interface AskFormsDeps {
  readonly log: HTMLElement;
  readonly drafts: AskFormDrafts;
  readonly getTopic: () => string;
  readonly getMessage: (key: string) => TranscriptMessage | undefined;
  readonly post?: typeof post;
}

export interface AskForms {
  /** Replaces a message's markup. A form in it that is still the same form is left standing. */
  draw(el: HTMLElement, key: string, html: string): void;
  /** The message was painted, changed or not. */
  painted(key: string, m: TranscriptMessage, hist: boolean): void;
  /** The log is about to be emptied, or a message taken out of it. */
  leave(root?: HTMLElement): void;
  /** Another topic is shown from here. */
  entered(): void;
  /** Gives the form its focus back, once it is in the document. */
  refocus(): void;
  /** A field has the focus it was given back, and the person has pressed nothing since: opening the topic leaves it there. */
  holdsFocus(): boolean;
  attach(doc: Document): Disposable;
}

interface Mounted {
  readonly id: string;
  readonly key: string;
  readonly html: string;
}

const rowsOf = (form: Element): HTMLElement[] => Array.from(form.querySelectorAll<HTMLElement>('.ask-fd'));

/** The control the row is read from and focused on: of a radio group, the one that is on. */
function controlOf(row: Element): HTMLInputElement | FhDropdownElement {
  return (row.querySelector('.ask-in:checked') ?? row.querySelector('.ask-in')) as HTMLInputElement | FhDropdownElement;
}

const kindOf = (c: Element): string => c.getAttribute('type') ?? '';

function readRow(row: HTMLElement): Raw {
  const c = controlOf(row) as HTMLInputElement;
  if (kindOf(c) === 'checkbox') return c.checked;
  return kindOf(c) === 'radio' && !c.checked ? '' : c.value;
}

function writeRow(row: HTMLElement, raw: Raw): void {
  const c = controlOf(row) as HTMLInputElement;
  if (kindOf(c) === 'radio') {
    for (const r of row.querySelectorAll<HTMLInputElement>('.ask-in')) r.checked = r.value === raw;
  } else if (typeof raw === 'boolean') c.checked = raw;
  else c.value = raw;
}

function describeChoice(row: Element): void {
  const line = row.querySelector('.ask-od');
  if (!line) return;
  const options = Array.from(row.querySelectorAll('option'));
  // Not in the document yet, the list is not an element with a value.
  const value = (controlOf(row).value as string | undefined) ?? options.find((o) => o.hasAttribute('selected'))?.value;
  line.textContent = options.find((o) => o.value === value)?.title ?? '';
}

function mark(row: HTMLElement, wrong: MessageKey | undefined): void {
  const line = row.querySelector<HTMLElement>('.ask-fe');
  if (!line || (!wrong && line.hidden)) return;
  line.hidden = !wrong;
  line.textContent = wrong ? tr(wrong) : '';
  row.classList.toggle('bad', Boolean(wrong));
  for (const c of row.querySelectorAll('.ask-in')) {
    if (wrong) c.setAttribute('aria-invalid', 'true');
    else c.removeAttribute('aria-invalid');
  }
}

/** Gives `parent` the children of `next`, around the one of its own that stays. */
function refill(parent: Element, stays: Element, next: ParentNode, itsPlace: Element): void {
  for (const n of Array.from(parent.childNodes)) if (n !== stays) n.remove();
  const kids = Array.from(next.childNodes);
  const at = kids.indexOf(itsPlace);
  stays.before(...kids.slice(0, at));
  stays.after(...kids.slice(at + 1));
}

/** For ids: a message's own are not unique across the editors of a page. */
let serial = 0;

class AskFormsImpl implements AskForms {
  private readonly _mounted = new WeakMap<Element, Mounted>();
  /** Where the person last typed in this editor, when that was in a form. */
  private _last: Element | null = null;
  private _due: HTMLFormElement | null = null;
  /** The person has pressed something since the topic was entered: the focus is theirs. */
  private _acted = false;

  constructor(private readonly _deps: AskFormsDeps) {}

  draw(el: HTMLElement, key: string, html: string): void {
    const old = el.querySelector<HTMLFormElement>(FORM);
    if (!old && !html.includes('ask-form')) {
      setWorkdirMarkup(el, html);
      this._showLeft(el, key);
      return;
    }
    const next = el.ownerDocument.createElement('template');
    next.innerHTML = html;
    const fresh = next.content.querySelector(FORM);
    const source = fresh?.outerHTML ?? '';
    if (old && fresh && this._mounted.get(old)?.html === source) {
      const card = old.parentElement!;
      const nextCard = fresh.parentElement!;
      refill(card, old, nextCard, fresh);
      for (const a of Array.from(nextCard.attributes)) card.setAttribute(a.name, a.value);
      refill(el, card, next.content, nextCard);
      return;
    }
    const had = Boolean(old?.contains(el.ownerDocument.activeElement));
    this.leave(el);
    setWorkdirMarkup(el, html);
    this._showLeft(el, key);
    const form = el.querySelector<HTMLFormElement>(FORM);
    if (form) this._mount(form, key, source, had);
  }

  painted(key: string, m: TranscriptMessage, hist: boolean): void {
    const id = this._id(key);
    const d = this._deps.drafts.get(id);
    if (!d) return;
    if (m.pluginCard) {
      this._paintedPluginCard(id, d, m);
      return;
    }
    if (m.ask?.state === 'withdrawn') {
      this._letGo(d, m.ask.fields ?? []);
    } else if (m.ask?.state !== 'open') {
      this._deps.drafts.delete(id);
    } else if (hist || !m.buttons?.length) {
      d.orphan = true;
      d.sending = undefined;
    } else if (d.sending?.taken) {
      this._release(id, d, d.sending);
    } else if (d.sending) {
      d.sending.redrawn = true;
    }
  }

  private _paintedPluginCard(id: string, d: AskFormDraft, m: TranscriptMessage): void {
    if (m.pluginCard?.state !== 'open') {
      this._deps.drafts.delete(id);
    } else if (!m.buttons?.length) {
      d.orphan = true;
      d.sending = undefined;
    } else if (d.sending?.taken) {
      this._release(id, d, d.sending);
    } else if (d.sending) {
      d.sending.redrawn = true;
    }
  }

  leave(root: HTMLElement = this._deps.log): void {
    for (const form of root.querySelectorAll<HTMLFormElement>(FORM)) {
      const m = this._mounted.get(form);
      if (m && (this._deps.drafts.has(m.id) || form.contains(this._last))) this._keep(form, m);
    }
  }

  entered(): void {
    this._acted = false;
    this._last = null;
    this._due = null;
  }

  refocus(): void {
    const form = this._due;
    if (!form?.isConnected) return;
    this._due = null;
    const m = this._mounted.get(form);
    const at = m && this._deps.drafts.get(m.id)?.at;
    const row = at && rowsOf(form)[at.field];
    if (!row) return;
    const c = controlOf(row);
    c.focus({ preventScroll: true });
    if (at.start !== null) (c as HTMLInputElement).setSelectionRange(at.start, at.end);
  }

  holdsFocus(): boolean {
    const { log } = this._deps;
    const active = log.ownerDocument.activeElement;
    return !this._acted && Boolean(active?.closest(FORM)) && log.contains(active);
  }

  attach(doc: Document): Disposable {
    const { log } = this._deps;
    const store = new DisposableStore();
    const formOf = (e: Event): HTMLFormElement | null => {
      const form = e.target instanceof Element ? e.target.closest<HTMLFormElement>(FORM) : null;
      return form && log.contains(form) ? form : null;
    };
    const typed = (e: Event): void => {
      const form = formOf(e);
      const m = form && this._mounted.get(form);
      const row = (e.target as Element).closest<HTMLElement>('.ask-fd');
      if (!form || !m || !row) return;
      mark(row, undefined);
      describeChoice(row);
      this._keep(form, m);
    };
    const acted = (): void => {
      this._acted = true;
    };
    store.add(addDisposableListener(log, 'input', typed));
    store.add(addDisposableListener(log, 'change', typed));
    store.add(
      // Enter in a field arrives here too, and never the one that ends an IME's composition: the browser knows.
      addDisposableListener(log, 'submit', (e) => {
        const form = formOf(e);
        if (!form) return;
        e.preventDefault();
        this._submit(form);
      }),
    );
    store.add(
      addDisposableListener(log, 'click', (e) => {
        const form = formOf(e);
        if (!form) this._last = null;
        else if ((e.target as Element).closest('[data-form-cancel]')) this._send(form, 'cancel');
      }),
    );
    store.add(
      addDisposableListener(doc, 'focusin', (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (formOf(e)) this._last = target;
        else if (target?.matches('input, textarea') && log.closest('.wb-topic-editor')?.contains(target)) this._last = null;
      }),
    );
    store.add(addDisposableListener(doc, 'pointerdown', acted, true));
    store.add(addDisposableListener(doc, 'keydown', acted, true));
    return store;
  }

  private _id(key: string): string {
    return `${this._deps.getTopic()} ${key}`;
  }

  private _mount(form: HTMLFormElement, key: string, html: string, had: boolean): void {
    const id = this._id(key);
    this._mounted.set(form, { id, key, html });
    for (const row of rowsOf(form)) {
      const c = row.querySelector('.ask-in')!;
      const line = row.querySelector('.ask-fe')!;
      line.id = `ask-form-${++serial}`;
      for (const one of row.querySelectorAll('.ask-in')) one.setAttribute('aria-describedby', line.id);
      const label = row.querySelector<HTMLLabelElement>(':scope > label.ask-l');
      if (!label || c.getAttribute('type') === 'radio') continue;
      c.id = `${line.id}-in`;
      label.htmlFor = c.id;
    }
    const d = this._deps.drafts.get(id) ?? this._takeOver(id, html);
    if (d) {
      d.orphan = false;
      rowsOf(form).forEach((row, i) => writeRow(row, d.raw[i] ?? ''));
    }
    for (const row of rowsOf(form)) describeChoice(row);
    this._show(form, d);
    const active = form.ownerDocument.activeElement;
    if (!d?.at || !(had || !this._acted || !active || active === form.ownerDocument.body)) return;
    this._due = form;
    this.refocus();
  }

  /** A form its agent took back lists what was typed into it, in place of what it asked for. */
  private _showLeft(el: HTMLElement, key: string): void {
    const ask = this._deps.getMessage(key)?.ask;
    const d = this._deps.drafts.get(this._id(key));
    const asked = el.querySelector('.ask[data-st="withdrawn"] > .ask-os');
    if (!d || ask?.state !== 'withdrawn' || !ask.fields || !asked) return;
    const left = leftInFormHtml(ask.fields, d.raw);
    if (left) asked.outerHTML = left;
  }

  /** Nothing takes this draft any more: it is only there to be read, without what the agent called a password. */
  private _letGo(d: AskFormDraft, fields: readonly ElicitField[]): void {
    d.raw = d.raw.map((v, i) => {
      const f = fields[i];
      return f?.kind === 'text' && f.secret ? '' : v;
    });
    d.at = undefined;
    d.sending = undefined;
    d.orphan = false;
    if (!this._last?.isConnected) this._last = null;
  }

  /** The gateway restarted and the agent's form was asked again, as another message. */
  private _takeOver(id: string, html: string): AskFormDraft | undefined {
    const { drafts } = this._deps;
    const topic = this._deps.getTopic();
    for (const [was, d] of drafts) {
      if (!d.orphan || d.topic !== topic || d.html !== html) continue;
      drafts.delete(was);
      drafts.set(id, d);
      return d;
    }
    return undefined;
  }

  private _keep(form: HTMLFormElement, m: Mounted): AskFormDraft {
    const { drafts } = this._deps;
    const d = drafts.get(m.id) ?? { topic: this._deps.getTopic(), html: m.html, raw: [] };
    const rows = rowsOf(form);
    d.raw = rows.map(readRow);
    const field = rows.findIndex((row) => row.contains(this._last));
    const c = field < 0 ? undefined : (controlOf(rows[field]!) as HTMLInputElement);
    d.at = c && { field, start: kindOf(c) === 'text' ? c.selectionStart : null, end: kindOf(c) === 'text' ? c.selectionEnd : null };
    drafts.set(m.id, d);
    return d;
  }

  private _submit(form: HTMLFormElement): void {
    const m = this._mounted.get(form);
    const msg = m && this._deps.getMessage(m.key);
    const fields = msg?.ask?.fields ?? msg?.pluginCard?.form?.fields;
    if (!fields) return;
    const rows = rowsOf(form);
    const { values, wrong } = readValues(fields, rows.map(readRow));
    rows.forEach((row, i) => mark(row, wrong.get(i)));
    const [first] = wrong.keys();
    if (first !== undefined) controlOf(rows[first]!).focus();
    else this._send(form, 'submit', values);
  }

  private _send(form: HTMLFormElement, by: Sending['by'], values?: FormValues): void {
    const m = this._mounted.get(form);
    const message = m && this._deps.getMessage(m.key);
    const explicitId = form.getAttribute(by === 'submit' ? 'data-submit-btn' : 'data-cancel-btn');
    const buttonId = explicitId || message?.buttons?.[by === 'submit' ? 0 : 1]?.id;
    if (!m || !message || !buttonId) return;
    const d = this._keep(form, m);
    if (d.sending) return;
    const mine: Sending = { by, taken: false, redrawn: false };
    d.sending = mine;
    d.failed = false;
    this._show(form, d);
    const click = { topic: this._deps.getTopic(), messageId: message.id, buttonId, ...(values ? { form: values } : {}) };
    (this._deps.post ?? post)('api/click', click, 1, POST_LIMIT_MS)
      .then((r) => {
        if (!r.ok) throw new Error(`api/click answered ${r.status}`);
        mine.taken = true;
        if (mine.redrawn) this._release(m.id, d, mine);
        else setTimeout(() => this._release(m.id, d, mine), TAKEN_MS);
      })
      .catch(() => {
        d.failed = !mine.redrawn;
        this._release(m.id, d, mine);
      });
  }

  private _release(id: string, d: AskFormDraft, sending: Sending): void {
    if (d.sending !== sending) return;
    d.sending = undefined;
    for (const form of this._deps.log.querySelectorAll<HTMLFormElement>(FORM)) if (this._mounted.get(form)?.id === id) this._show(form, d);
  }

  private _show(form: HTMLFormElement, d: AskFormDraft | undefined): void {
    for (const b of form.querySelectorAll('button')) {
      b.disabled = Boolean(d?.sending);
      b.classList.toggle('busy', d?.sending?.by === (b.type === 'submit' ? 'submit' : 'cancel'));
    }
    const line = form.querySelector<HTMLElement>('.ask-fail')!;
    line.hidden = !d?.failed;
    line.textContent = d?.failed ? tr('msg.askFormFailed') : '';
  }
}

export function createAskForms(deps: AskFormsDeps): AskForms {
  return new AskFormsImpl(deps);
}
