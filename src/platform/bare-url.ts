/**
 * The bare URL that starts at `escaped[at]`, in text already HTML-escaped; null when none does.
 *
 * It ends where the sentence around it goes on: at a space, a quote or angle bracket (escaped, they
 * are entities), CJK punctuation, or the punctuation left at its end. `&amp;` is part of it.
 */
export function bareUrlAt(escaped: string, at: number): string | null {
  if (escaped[at] !== 'h' || (at > 0 && /[\w/]/.test(escaped[at - 1] ?? ''))) return null;
  const m = /^https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s<>"'，。、；：！？（）【】《》「」『』“”‘’…])+/.exec(escaped.slice(at));
  // The lookbehind has a run of punctuation tried from its start only, as in web-markdown.ts takeHeading.
  return m ? m[0].replace(/(?<![.,:!?)\]])[.,:!?)\]]+$/, '') : null;
}

/** A link off the operator's own page. `url` and `label` are escaped, `"` included. */
export function anchor(url: string, label: string): string {
  return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

/** Escaped text with its bare URLs made links, and not one character of it changed. */
export function linkBareUrls(escaped: string): string {
  let out = '';
  let from = 0;
  for (let i = escaped.indexOf('http'); i !== -1; i = escaped.indexOf('http', i + 4)) {
    if (i < from) continue;
    const url = bareUrlAt(escaped, i);
    if (!url) continue;
    out += escaped.slice(from, i) + anchor(url, url);
    from = i + url.length;
  }
  return out + escaped.slice(from);
}
