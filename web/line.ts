// One line of the "Match lines" section: a search field with a list, and the
// time at which the line was heard.

import type { CuePoint } from '../src/api-types';
import { $ } from './dom.js';
import { latinDigits, parseTime, searchable } from './format.js';

const MAX_SHOWN = 100;

/** A subtitle line, prepared for searching. */
export interface SearchCue {
  index: number;
  clock: string;
  text: string;
  search: string;
}

export interface Line {
  readonly picked: SearchCue | null;
  refilter(): void;
  unpick(): void;
  clear(): void;
  focus(): void;
  /** null after showing what is missing. */
  read(other?: Line): CuePoint | null;
  focusError(): void;
}

/** What there is to search in. */
export interface LoadedLines {
  cues: SearchCue[] | null; // null while loading or after an error
  failed: boolean;
}

// A search such as 1:02 also finds lines by their time.
function findLines(cues: SearchCue[], text: string): SearchCue[] {
  const words = searchable(text).split(' ');
  const digits = latinDigits(text);
  const time = /^\s*[\d:]+\s*$/.test(digits) && digits.trim();
  return cues.filter((cue) =>
    words.every((word) => cue.search.includes(word)) || (time && cue.clock.startsWith(time)));
}

function describeCount(cues: SearchCue[] | null, found: number): string {
  if (!cues) return 'Loading lines…';
  if (cues.length === 0) return 'This subtitle has no lines.';
  if (found === 0) return 'No line matches. Try fewer words.';
  if (found > MAX_SHOWN) return `First ${MAX_SHOWN} of ${found} lines. Type words or a time to see others.`;
  return `${found} ${found === 1 ? 'line' : 'lines'}`;
}

function element(tag: 'li' | 'span', className: string, text: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function createOption(cue: SearchCue, id: string): HTMLElement {
  const option = element('li', '', '');
  option.id = id;
  option.setAttribute('role', 'option');
  option.setAttribute('aria-selected', 'false');
  const text = element('span', 'cue-text', cue.text);
  text.dir = 'auto';
  option.append(element('span', 'cue-time', cue.clock), ' ', text);
  return option;
}

export function createLine(number: number, lines: () => LoadedLines): Line {
  const at = (name: string) => $(`${name}-${number}`);
  const search = $(`search-${number}`, HTMLInputElement);
  const list = at('list');
  const heard = $(`heard-${number}`, HTMLInputElement);
  let picked: SearchCue | null = null;
  let shown: SearchCue[] = [];
  let active = -1;

  const isOpen = () => !at('popup').hidden;

  function setError(name: 'search' | 'heard', text: string) {
    at(`${name}-error`).textContent = text;
    at(`${name}-error`).hidden = text === '';
    at(name).setAttribute('aria-invalid', String(text !== ''));
  }

  function setActive(index: number) {
    list.children[active]?.setAttribute('aria-selected', 'false');
    active = index;
    const option = list.children[active];
    if (!option) return search.removeAttribute('aria-activedescendant');
    option.setAttribute('aria-selected', 'true');
    option.scrollIntoView({ block: 'nearest' });
    search.setAttribute('aria-activedescendant', option.id);
  }

  function close() {
    at('popup').hidden = true;
    search.setAttribute('aria-expanded', 'false');
    setActive(-1);
  }

  function filter() {
    const { cues, failed } = lines();
    const found = findLines(cues ?? [], search.value);
    setActive(-1);
    shown = found.slice(0, MAX_SHOWN);
    list.replaceChildren(...shown.map((cue, index) => createOption(cue, `option-${number}-${index}`)));
    list.scrollTop = 0;
    list.hidden = shown.length === 0;
    at('count').textContent = failed ? 'The lines could not be loaded.' : describeCount(cues, found.length);
  }

  function open() {
    filter();
    at('popup').hidden = false;
    search.setAttribute('aria-expanded', 'true');
  }

  function pick(cue: SearchCue | null) {
    picked = cue;
    close();
    at('finder').hidden = Boolean(cue);
    at('picked').hidden = !cue;
    if (!cue) return;
    at('picked-time').textContent = cue.clock;
    at('picked-text').textContent = cue.text;
    setError('search', '');
  }

  function choose(cue: SearchCue) {
    pick(cue);
    heard.focus();
  }

  search.addEventListener('focus', open);
  search.addEventListener('click', () => isOpen() || open());
  search.addEventListener('blur', close);
  search.addEventListener('input', () => {
    setError('search', '');
    open();
  });
  search.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen()) open();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      if (shown.length) setActive(active < 0 && step < 0 ? shown.length - 1 : (active + step + shown.length) % shown.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const cue = shown[active] ?? (shown.length === 1 ? shown[0] : null);
      if (isOpen() && cue) choose(cue);
    } else if (event.key === 'Escape' && isOpen()) {
      event.preventDefault();
      close();
    }
  });
  // Keeps the focus in the search field while the list is used.
  at('popup').addEventListener('mousedown', (event) => event.preventDefault());
  list.addEventListener('click', (event) => {
    const option = event.target instanceof Element ? event.target.closest('li') : null;
    const index = option ? [...list.children].indexOf(option) : -1;
    if (index >= 0) choose(shown[index]);
  });
  at('change').addEventListener('click', () => {
    pick(null);
    search.focus();
    search.select();
  });
  heard.addEventListener('input', () => setError('heard', ''));

  return {
    get picked() { return picked; },
    refilter: () => isOpen() && filter(),
    unpick() {
      const hadFocus = at('picked').contains(document.activeElement);
      pick(null);
      if (hadFocus) search.focus();
    },
    clear() {
      search.value = '';
      heard.value = '';
      setError('search', '');
      setError('heard', '');
      pick(null);
    },
    focus: () => (picked ? heard : search).focus(),
    read(other?: Line) {
      const { seconds, error } = parseTime(heard.value);
      let missing = picked ? '' : 'Choose the line you heard.';
      if (picked && picked === other?.picked) missing = 'Choose two different lines.';
      setError('search', missing);
      setError('heard', error ?? '');
      if (missing || !picked || error !== undefined) return null;
      return { cue: picked.index, heard: seconds };
    },
    focusError() {
      if (at('search-error').hidden) heard.focus();
      else (picked ? at('change') : search).focus();
    },
  };
}
