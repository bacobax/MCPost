/**
 * The language of the app (SPEC §1.7): Italian unless the person chose English, whatever the browser says.
 * Every text is written in both languages where it is used, `tr('Bozze', 'Drafts')`, so neither can be
 * forgotten. Call `tr` while rendering, not in module constants: those would keep the first language.
 */
import { useSyncExternalStore } from 'react';

export type Lang = 'it' | 'en';

const STORED = 'mcpost.lang';
const read = (): Lang => (localStorage.getItem(STORED) === 'en' ? 'en' : 'it');

let current = read();
const listeners = new Set<() => void>();

function apply(next: Lang): void {
  current = next;
  document.documentElement.lang = next;
  for (const listener of listeners) listener();
}
apply(current);
// Changed in another tab.
window.addEventListener('storage', (event) => {
  if (event.key === STORED || event.key === null) apply(read());
});

export const lang = () => current;

export function setLang(next: Lang): void {
  localStorage.setItem(STORED, next);
  apply(next);
}

/** Used by the root components: a new language renders everything below them again, keeping what was typed. */
export const useLang = () =>
  useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, lang);

export const tr = (italian: string, english: string) => (current === 'it' ? italian : english);

/** For dates and numbers: the browser's own variant of the language (en-US, it-CH…) when it has one. */
export const locale = () => navigator.languages.find((l) => l.split('-')[0] === current) ?? (current === 'it' ? 'it-IT' : 'en-GB');
