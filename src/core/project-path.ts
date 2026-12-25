/**
 * A file or a directory as git names it, from how a person writes it. Nothing for what is not one in the
 * project: a pattern, a way out of it, or the project as a whole. The page imports this too: no imports here.
 */
export function projectPath(text: string): string | undefined {
  const at = text.trim().replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
  return !at || /^[/~]|[*?\\\n]/.test(at) || at.split('/').some((part) => part === '.' || part === '..') ? undefined : at;
}

/** Whether a file, as git names it, is one of these places or in one. Letter by letter: to git `Src` is not `src`. */
export const inPlaces = (file: string, places: readonly string[]): boolean => places.some((p) => file === p || file.startsWith(`${p}/`));
