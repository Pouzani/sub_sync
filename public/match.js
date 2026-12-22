// The "Match lines" section: pick one or two lines and say when they were heard.

import { clock, latinDigits, parseTime, plainText, searchable } from './format.js';

const MAX_SHOWN = 100;
const $ = (id) => document.getElementById(id);

export function createMatch({ request, change, say, offlineMessage }) {
  let subId = null;
  let cues = null; // null while loading or after an error
  let loadFailed = null; // null, 'offline' or 'error'
  let sending = false;
  const lines = [1, 2].map(createLine);

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function createLine(number) {
    const at = (name) => $(`${name}-${number}`);
    const search = at('search');
    const list = at('list');
    const heard = at('heard');
    let picked = null;
    let shown = [];
    let active = -1;

    const isOpen = () => !at('popup').hidden;

    function setError(name, text) {
      at(`${name}-error`).textContent = text;
      at(`${name}-error`).hidden = text === '';
      at(name).setAttribute('aria-invalid', String(text !== ''));
    }

    function setActive(index) {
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
      const query = searchable(search.value);
      const words = query.split(' ');
      // A search such as 1:02 also finds lines by their time.
      const time = /^\s*[\d:]+\s*$/.test(latinDigits(search.value)) && latinDigits(search.value).trim();
      const found = (cues ?? []).filter((cue) =>
        words.every((word) => cue.search.includes(word)) || (time && cue.clock.startsWith(time)));
      setActive(-1);
      shown = found.slice(0, MAX_SHOWN);
      list.replaceChildren(...shown.map((cue, index) => {
        const option = element('li', '', '');
        option.id = `option-${number}-${index}`;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        const text = element('span', 'cue-text', cue.text);
        text.dir = 'auto';
        option.append(element('span', 'cue-time', cue.clock), ' ', text);
        return option;
      }));
      list.scrollTop = 0;
      list.hidden = shown.length === 0;
      let count = `${found.length} ${found.length === 1 ? 'line' : 'lines'}`;
      if (loadFailed) count = 'The lines could not be loaded.';
      else if (!cues) count = 'Loading lines…';
      else if (cues.length === 0) count = 'This subtitle has no lines.';
      else if (found.length === 0) count = 'No line matches. Try fewer words.';
      else if (found.length > MAX_SHOWN) count = `First ${MAX_SHOWN} of ${found.length} lines. Type words or a time to see others.`;
      at('count').textContent = count;
    }

    function open() {
      filter();
      at('popup').hidden = false;
      search.setAttribute('aria-expanded', 'true');
    }

    function pick(cue) {
      picked = cue;
      close();
      at('finder').hidden = Boolean(cue);
      at('picked').hidden = !cue;
      if (!cue) return;
      at('picked-time').textContent = cue.clock;
      at('picked-text').textContent = cue.text;
      setError('search', '');
    }

    function choose(cue) {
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
      const index = [...list.children].indexOf(event.target.closest('li'));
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
      // Returns { cue, heard }, or null after showing what is missing.
      read(other) {
        const { seconds, error } = parseTime(heard.value);
        let missing = picked ? '' : 'Choose the line you heard.';
        if (picked && picked === other?.picked) missing = 'Choose two different lines.';
        setError('search', missing);
        setError('heard', error ?? '');
        if (missing || error) return null;
        return { cue: picked.index, heard: seconds };
      },
      focusError() {
        if (at('search-error').hidden) heard.focus();
        else (picked ? at('change') : search).focus();
      },
    };
  }

  async function load() {
    const id = subId;
    cues = null;
    loadFailed = null;
    renderLoading();
    try {
      const data = await request(`/subtitles/${id}/cues`);
      if (id !== subId) return;
      cues = data.cues
        .map((cue) => ({ index: cue.index, clock: clock(cue.start), text: plainText(cue.text) }))
        .filter((cue) => cue.text !== '');
      for (const cue of cues) cue.search = searchable(cue.text);
    } catch (error) {
      if (id !== subId) return;
      loadFailed = error instanceof TypeError ? 'offline' : 'error';
      $('cues-error-text').textContent = loadFailed === 'offline' ? offlineMessage : error.message;
    }
    renderLoading();
  }

  function renderLoading() {
    const retryHadFocus = document.activeElement === $('cues-retry');
    $('cues-error').hidden = !loadFailed;
    if (retryHadFocus && !loadFailed) lines[0].focus();
    for (const line of lines) line.refilter();
  }

  function showSecond(visible) {
    $('line-2').hidden = !visible;
    $('add-line').hidden = visible;
    $('legend-1').textContent = visible ? 'First line' : 'Line';
    $('match').textContent = visible ? 'Match both lines' : 'Match this line';
  }

  $('cues-retry').addEventListener('click', load);
  $('add-line').addEventListener('click', () => {
    showSecond(true);
    lines[1].focus();
  });
  $('remove-line').addEventListener('click', () => {
    lines[1].clear();
    showSecond(false);
    $('add-line').focus();
  });
  $('match-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sending) return;
    say('');
    const used = $('line-2').hidden ? [lines[0]] : lines;
    const points = used.map((line, index) => line.read(used[index - 1]));
    const wrong = points.indexOf(null);
    if (wrong >= 0) return used[wrong].focusError();
    sending = true;
    if (points.length === 1) await change('one-point', points[0], 'match');
    else await change('two-point', { points }, 'match');
    sending = false;
  });

  return {
    // Called on every poll, so it does nothing unless something changed.
    show(id, isNewVideo) {
      if (isNewVideo) {
        for (const line of lines) line.clear();
        showSecond(false);
      }
      if (id !== subId) {
        const hadPick = lines.some((line) => line.picked);
        for (const line of lines) if (line.picked) line.unpick();
        subId = id;
        if (hadPick) say('The subtitle changed, so choose the line again.', false, 'match');
        load();
      } else if (loadFailed === 'offline') {
        load();
      }
    },
  };
}
