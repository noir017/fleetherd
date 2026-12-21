import { COMBOBOX_TAG, createComboboxClass } from './combobox.js';
import { createDropdownClass, DROPDOWN_TAG } from './dropdown.js';

export { COMBOBOX_TAG, filterSuggestions, type FhComboboxElement } from './combobox.js';
export { DROPDOWN_TAG, type FhDropdownElement } from './dropdown.js';
export {
  ListboxPopup,
  listboxPopup,
  placeListbox,
  type ListboxItem,
  type ListboxOpenOptions,
  type ListboxPlacement,
} from './popup.js';

/**
 * Registers both elements in a window. Each window gets classes of its own (they extend that
 * window's HTMLElement), so a page and a test's second jsdom window can both use them.
 */
export function defineDropdownElements(win: Window & typeof globalThis): void {
  const registry = win.customElements;
  if (!registry) return;
  if (!registry.get(DROPDOWN_TAG)) registry.define(DROPDOWN_TAG, createDropdownClass(win));
  if (!registry.get(COMBOBOX_TAG)) registry.define(COMBOBOX_TAG, createComboboxClass(win));
}

if (typeof window !== 'undefined') defineDropdownElements(window);
