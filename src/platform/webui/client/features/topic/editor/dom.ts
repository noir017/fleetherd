import { type MessageKey, t as tr } from '../../../i18n/index.js';
import { icon } from '../../../../icons.js';
import type { TopicEditorElements, TopicEditorIcons } from './types.js';

export const DEFAULT_TOPIC_EDITOR_ICONS: TopicEditorIcons = {
  menu: icon('menu'),
  back: icon('chevronLeft'),
  more: icon('more'),
  tools: icon('tools'),
  plus: icon('plus'),
  mic: icon('mic'),
  stop: icon('stop'),
  send: icon('send'),
  copy: icon('copy'),
  check: icon('check'),
  cross: icon('cross'),
  clock: icon('clock'),
  bolt: icon('bolt'),
  undo: icon('undo'),
  rewind: icon('rewind'),
  fork: icon('fork'),
  power: icon('power'),
  pause: icon('pause'),
  trash: icon('trash'),
  git: icon('git'),
  folder: icon('folder'),
  terminal: icon('terminal'),
  offline: icon('offline'),
  diff: icon('diff'),
  wrap: icon('wrap'),
};

export function resolveTopicEditorIcons(overrides?: Partial<TopicEditorIcons>): TopicEditorIcons {
  return { ...DEFAULT_TOPIC_EDITOR_ICONS, ...overrides };
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

function assignIdIfAbsent(doc: Document, node: HTMLElement, id: string): void {
  if (!doc.getElementById(id)) node.id = id;
}

function buildHeaderDom(doc: Document, icons: TopicEditorIcons) {
  const header = el(doc, 'header', 'wb-topic-header th');
  const menuBtn = el(doc, 'button', 'wb-icon-btn wb-topic-menu');
  assignIdIfAbsent(doc, menuBtn, 'expand-sidebar');
  menuBtn.type = 'button';
  menuBtn.dataset.mobileDrawerToggle = '1';
  menuBtn.innerHTML = icons.menu ?? DEFAULT_TOPIC_EDITOR_ICONS.menu ?? '';

  const backBtn = el(doc, 'button', 'wb-icon-btn wb-topic-back');
  backBtn.type = 'button';
  backBtn.hidden = true;
  backBtn.innerHTML = icons.back;

  const statusDotHost = el(doc, 'span', 'wb-topic-dot');
  const titleEl = el(doc, 'span', 'wb-topic-title tt');
  assignIdIfAbsent(doc, titleEl, 'topic-title');
  const statePillEl = el(doc, 'span', 'wb-topic-pill pill');
  statePillEl.hidden = true;
  const connPillEl = el(doc, 'span', 'wb-topic-conn');
  connPillEl.hidden = true;

  const spacer = el(doc, 'span', 'wb-spacer sp');
  const toolsHost = el(doc, 'div', 'wb-topic-tools tools');
  toolsHost.hidden = true;

  const moreBtn = el(doc, 'button', 'wb-icon-btn wb-topic-more');
  moreBtn.type = 'button';
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.innerHTML = icons.more;

  const quickBtn = el(doc, 'button', 'wb-icon-btn wb-topic-side-btn wb-topic-quick-btn');
  quickBtn.type = 'button';
  quickBtn.hidden = true;
  quickBtn.setAttribute('aria-haspopup', 'menu');
  quickBtn.setAttribute('aria-expanded', 'false');
  const quickIcon = el(doc, 'span', 'wb-topic-side-icon');
  quickIcon.innerHTML = icons.tools ?? DEFAULT_TOPIC_EDITOR_ICONS.tools ?? '';
  quickBtn.append(quickIcon);

  const sideHost = el(doc, 'div', 'wb-topic-side');
  sideHost.hidden = true;

  header.append(menuBtn, backBtn, statusDotHost, titleEl, statePillEl, connPillEl, spacer, toolsHost, moreBtn, quickBtn, sideHost);
  return { header, menuBtn, backBtn, statusDotHost, titleEl, statePillEl, connPillEl, toolsHost, moreBtn, quickBtn, sideHost };
}

function buildBtwAndModelPopDom(doc: Document, icons: TopicEditorIcons) {
  const btwBox = el(doc, 'div', 'wb-topic-btw');
  assignIdIfAbsent(doc, btwBox, 'btw');
  btwBox.hidden = true;
  btwBox.setAttribute('role', 'dialog');
  const btwHead = el(doc, 'div', 'btw-head');
  const btwTag = el(doc, 'span', 'btw-tag');
  btwTag.textContent = 'btw';
  const btwQ = el(doc, 'div', 'wb-btw-q');
  assignIdIfAbsent(doc, btwQ, 'btw-q');
  const btwClose = el(doc, 'button', 'wb-icon-btn wb-btw-close');
  assignIdIfAbsent(doc, btwClose, 'btw-close');
  btwClose.type = 'button';
  btwClose.innerHTML = icons.cross;
  btwHead.append(btwTag, btwQ, btwClose);
  const btwBody = el(doc, 'div', 'wb-btw-body');
  assignIdIfAbsent(doc, btwBody, 'btw-body');
  btwBox.append(btwHead, btwBody);

  const modelPop = el(doc, 'div', 'wb-topic-model-pop');
  assignIdIfAbsent(doc, modelPop, 'model-pop');
  modelPop.hidden = true;
  modelPop.setAttribute('role', 'dialog');
  const mpGrab = el(doc, 'div', 'mp-grab');
  mpGrab.setAttribute('aria-hidden', 'true');
  const mpHead = el(doc, 'div', 'mp-head');
  const mpTitle = el(doc, 'div', 'mp-title');
  const mpHeading = el(doc, 'b', 'wb-mp-heading');
  assignIdIfAbsent(doc, mpHeading, 'mp-heading');
  const mpAgent = el(doc, 'span', 'wb-mp-agent');
  assignIdIfAbsent(doc, mpAgent, 'mp-agent');
  mpTitle.append(mpHeading, mpAgent);
  const mpClose = el(doc, 'button', 'wb-icon-btn wb-mp-close');
  assignIdIfAbsent(doc, mpClose, 'mp-close');
  mpClose.type = 'button';
  mpClose.innerHTML = icons.cross;
  mpHead.append(mpTitle, mpClose);

  const mpSearch = doc.createElement('fh-search');
  mpSearch.className = 'wb-mp-search';
  const mpFilter = el(doc, 'input', 'wb-mp-filter');
  assignIdIfAbsent(doc, mpFilter, 'mp-filter');
  mpFilter.type = 'text';
  mpFilter.autocomplete = 'off';
  mpFilter.spellcheck = false;
  mpSearch.append(mpFilter);

  const mpList = el(doc, 'div', 'wb-mp-list');
  assignIdIfAbsent(doc, mpList, 'mp-list');
  mpList.setAttribute('role', 'listbox');
  const mpFoot = el(doc, 'p', 'mp-foot');
  assignIdIfAbsent(doc, mpFoot, 'mp-foot');
  modelPop.append(mpGrab, mpHead, mpSearch, mpList, mpFoot);

  return { btwBox, btwQ, btwBody, btwClose, modelPop, mpHeading, mpAgent, mpClose, mpFilter, mpList, mpFoot };
}

function buildComposerDom(doc: Document, icons: TopicEditorIcons) {
  const hints = el(doc, 'div', 'wb-topic-hints');
  assignIdIfAbsent(doc, hints, 'hints');
  hints.hidden = true;
  const chips = el(doc, 'div', 'wb-topic-chips');
  assignIdIfAbsent(doc, chips, 'chips');

  const composerForm = el(doc, 'form', 'wb-topic-composer');
  assignIdIfAbsent(doc, composerForm, 'composer');
  const row = el(doc, 'div', 'wb-topic-composer-row comp');
  assignIdIfAbsent(doc, row, 'row');

  const input = el(doc, 'textarea', 'wb-topic-input');
  assignIdIfAbsent(doc, input, 'input');
  input.rows = 1;
  input.autocomplete = 'off';

  const picker = el(doc, 'input', 'wb-topic-picker');
  assignIdIfAbsent(doc, picker, 'picker');
  picker.type = 'file';
  picker.multiple = true;
  picker.hidden = true;

  const attachBtn = el(doc, 'button', 'wb-icon-btn wb-topic-attach');
  assignIdIfAbsent(doc, attachBtn, 'attach');
  attachBtn.type = 'button';
  attachBtn.innerHTML = icons.plus;

  // The model and effort switches (status/format.ts modelChips), inside the box they apply to.
  const modelEl = el(doc, 'div', 'wb-topic-model');
  assignIdIfAbsent(doc, modelEl, 'composer-model');
  modelEl.hidden = true;

  const micBtn = el(doc, 'button', 'wb-icon-btn wb-topic-mic');
  assignIdIfAbsent(doc, micBtn, 'mic');
  micBtn.type = 'button';
  micBtn.hidden = true;
  micBtn.innerHTML = icons.mic;

  const stopBtn = el(doc, 'button', 'wb-topic-stop');
  assignIdIfAbsent(doc, stopBtn, 'stop-turn');
  stopBtn.type = 'button';
  stopBtn.hidden = true;
  const stopLabel = el(doc, 'span', 'wb-send-label');
  const stopIcon = el(doc, 'span', 'wb-send-icon');
  stopIcon.setAttribute('aria-hidden', 'true');
  stopIcon.innerHTML = icons.stop;
  stopBtn.append(stopLabel, stopIcon);

  const sendBtn = el(doc, 'button', 'wb-topic-send send');
  sendBtn.type = 'submit';
  const sendLabel = el(doc, 'span', 'wb-send-label');
  const sendIcon = el(doc, 'span', 'wb-send-icon');
  sendIcon.setAttribute('aria-hidden', 'true');
  sendIcon.innerHTML = icons.send ?? DEFAULT_TOPIC_EDITOR_ICONS.send ?? '';
  sendBtn.append(sendLabel, sendIcon);

  row.append(input, picker, attachBtn, modelEl, micBtn, stopBtn, sendBtn);
  composerForm.append(hints, row);

  return { hints, chips, composerForm, input, picker, attachBtn, modelEl, micBtn, stopBtn, sendBtn };
}

/** The editor's fixed texts, all of them: written as it is built, and again when the language changes. */
export function paintTopicEditorTexts(els: TopicEditorElements): void {
  const name = (node: HTMLElement, title: MessageKey, spoken: MessageKey = title): void => {
    node.title = tr(title);
    node.setAttribute('aria-label', tr(spoken));
  };
  name(els.menuBtn, 'sidebar.showTopics');
  name(els.backBtn, 'common.back');
  name(els.moreBtn, 'topic.topicActions');
  name(els.powerBtn, 'topic.endAgent');
  name(els.btwClose, 'common.closeEsc', 'common.close');
  name(els.mpClose, 'common.closeEsc', 'common.close');
  els.quickEl.setAttribute('aria-label', tr('quick.aria'));
  name(els.quickBtn, 'quick.aria');
  name(els.attachBtn, 'composer.attachTitle');
  name(els.micBtn, 'composer.micTitle');
  name(els.stopBtn, 'composer.stopTitle');
  name(els.sendBtn, 'composer.sendTitle');
  els.stopBtn.querySelector('.wb-send-label')!.textContent = tr('composer.stop');
  els.sendBtn.querySelector('.wb-send-label')!.textContent = tr('composer.send');
  els.input.placeholder = tr('composer.placeholder');
  els.mpHeading.textContent = tr('modelPop.headingModel');
  els.mpFilter.placeholder = tr('modelPop.filterModels');
  els.mpFilter.setAttribute('aria-label', tr('modelPop.filterModels'));
  els.pendingQueueEl.setAttribute('aria-label', tr('pending.aria'));
  els.subagentTrayEl.setAttribute('aria-label', tr('subagents.aria'));
  els.planEl.setAttribute('aria-label', tr('plan.label'));
  els.statusEl.title = tr('status.tapDetails');
}

export function buildTopicEditorDom(doc: Document, icons: TopicEditorIcons): TopicEditorElements {
  const root = el(doc, 'section', 'wb-topic-editor');
  const head = buildHeaderDom(doc, icons);

  const forkNote = el(doc, 'button', 'wb-topic-fork-note');
  assignIdIfAbsent(doc, forkNote, 'fork-note');
  forkNote.type = 'button';
  forkNote.hidden = true;

  const log = el(doc, 'div', 'wb-topic-log log');
  assignIdIfAbsent(doc, log, 'log');
  const typingEl = el(doc, 'div', 'wb-topic-typing');
  assignIdIfAbsent(doc, typingEl, 'typing');
  typingEl.hidden = true;
  typingEl.textContent = '...';
  const noteEl = el(doc, 'div', 'wb-topic-note');
  assignIdIfAbsent(doc, noteEl, 'note');

  const barEl = el(doc, 'div', 'wb-topic-bar bar');
  assignIdIfAbsent(doc, barEl, 'bar');
  const askBarEl = el(doc, 'button', 'wb-topic-ask-bar');
  assignIdIfAbsent(doc, askBarEl, 'ask-bar');
  askBarEl.type = 'button';
  askBarEl.hidden = true;
  const pendingQueueEl = el(doc, 'div', 'wb-topic-pending-queue');
  assignIdIfAbsent(doc, pendingQueueEl, 'pending-queue');
  pendingQueueEl.hidden = true;

  const machineNoteEl = el(doc, 'div', 'wb-topic-machine-note');
  assignIdIfAbsent(doc, machineNoteEl, 'machine-note');
  machineNoteEl.setAttribute('role', 'status');
  machineNoteEl.hidden = true;

  const subagentTrayEl = el(doc, 'div', 'wb-topic-subagents');
  assignIdIfAbsent(doc, subagentTrayEl, 'subagents');
  subagentTrayEl.hidden = true;
  subagentTrayEl.setAttribute('role', 'region');

  const planEl = el(doc, 'div', 'wb-topic-plan');
  assignIdIfAbsent(doc, planEl, 'plan');
  planEl.hidden = true;
  planEl.setAttribute('role', 'region');
  const goalEl = el(doc, 'div', 'wb-topic-goal');
  assignIdIfAbsent(doc, goalEl, 'goal');
  goalEl.hidden = true;
  goalEl.setAttribute('role', 'button');
  goalEl.setAttribute('aria-expanded', 'false');

  const statusRowEl = el(doc, 'div', 'wb-topic-status-row');
  const statusEl = el(doc, 'div', 'wb-topic-status status');
  assignIdIfAbsent(doc, statusEl, 'status');
  statusEl.hidden = true;
  const dirEl = el(doc, 'span', 'wb-topic-dir');
  dirEl.hidden = true;
  // The chip shows the last folder of the path; the whole path is its title, and the hidden text
  // is what a screen reader reads (a generic span cannot carry an aria-label).
  const dirNameEl = el(doc, 'span', 'wb-topic-dir-name');
  dirNameEl.setAttribute('aria-hidden', 'true');
  const dirFullEl = el(doc, 'span', 'wb-sr-only');
  dirEl.innerHTML = icons.folder;
  dirEl.append(dirNameEl, dirFullEl);
  const powerBtn = el(doc, 'button', 'wb-icon-btn wb-topic-power');
  powerBtn.type = 'button';
  powerBtn.hidden = true;
  powerBtn.innerHTML = icons.power;
  statusRowEl.append(statusEl, dirEl, powerBtn);

  const popups = buildBtwAndModelPopDom(doc, icons);
  const composer = buildComposerDom(doc, icons);

  barEl.append(
    askBarEl,
    pendingQueueEl,
    machineNoteEl,
    goalEl,
    planEl,
    subagentTrayEl,
    popups.btwBox,
    popups.modelPop,
    composer.chips,
    composer.composerForm,
    statusRowEl,
  );

  const quickEl = el(doc, 'nav', 'wb-topic-quick');
  quickEl.hidden = true;

  root.append(head.header, forkNote, quickEl, log, typingEl, noteEl, barEl);

  const els: TopicEditorElements = {
    root,
    ...head,
    forkNote,
    quickEl,
    log,
    typingEl,
    noteEl,
    barEl,
    askBarEl,
    pendingQueueEl,
    machineNoteEl,
    subagentTrayEl,
    goalEl,
    planEl,
    statusRowEl,
    statusEl,
    dirEl,
    dirNameEl,
    dirFullEl,
    powerBtn,
    ...popups,
    ...composer,
  };
  paintTopicEditorTexts(els);
  return els;
}
