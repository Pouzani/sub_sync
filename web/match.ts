// The "Match lines" section: pick one or two lines and say when they were heard.

import type { CuePoint } from '../src/api-types';
import { $, setText, show } from './dom.js';
import { describeError, isOffline } from './errors.js';
import { clock, plainText, searchable } from './format.js';
import { createLine, type SearchCue } from './line.js';
import { request } from './request.js';

// The names of the places on the page that can show a message.
export type Place = 'auto' | 'nudge' | 'match' | 'reset';

interface MatchOptions {
  change(action: 'one-point', body: CuePoint, place: Place): Promise<void>;
  change(action: 'two-point', body: { points: CuePoint[] }, place: Place): Promise<void>;
  say(text: string, isError?: boolean, place?: Place): void;
}

interface Match {
  show(id: string, isNewVideo: boolean): void;
}

export function createMatch({ change, say }: MatchOptions): Match {
  let subId: string | null = null;
  let cues: SearchCue[] | null = null; // null while loading or after an error
  let loadFailed: 'offline' | 'error' | null = null;
  let sending = false;
  const lines = [1, 2].map((number) => createLine(number, () => ({ cues, failed: loadFailed !== null })));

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
        .filter((cue) => cue.text !== '')
        .map((cue) => ({ ...cue, search: searchable(cue.text) }));
    } catch (error) {
      if (id !== subId) return;
      loadFailed = isOffline(error) ? 'offline' : 'error';
      setText('cues-error-text', describeError(error));
    }
    renderLoading();
  }

  function renderLoading() {
    const retryHadFocus = document.activeElement === $('cues-retry');
    show('cues-error', loadFailed !== null);
    if (retryHadFocus && !loadFailed) lines[0].focus();
    for (const line of lines) line.refilter();
  }

  function showSecond(visible: boolean) {
    show('line-2', visible);
    show('add-line', !visible);
    setText('legend-1', visible ? 'First line' : 'Line');
    setText('match', visible ? 'Match both lines' : 'Match this line');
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
    const answers = used.map((line, index) => line.read(used[index - 1]));
    const wrong = answers.indexOf(null);
    if (wrong >= 0) return used[wrong].focusError();
    const points = answers.filter((answer) => answer !== null);
    sending = true;
    if (points.length === 1) await change('one-point', points[0], 'match');
    else await change('two-point', { points }, 'match');
    sending = false;
  });

  return {
    // Called on every poll, so it does nothing unless something changed.
    show(id: string, isNewVideo: boolean) {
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
