import { describeOffset, describeSpeed, latinDigits } from './format.js';
import { createMatch } from './match.js';

const POLL_MS = 2000;
const LANGUAGE_NAMES = { eng: 'English', fre: 'French', ara: 'Arabic' };
const STAGES = {
  checking: 'Checking the link',
  extracting: 'Reading the audio from the video',
  syncing: 'Matching the speech to the subtitle',
};
const OFFLINE = 'SubSync is not running. Start it again in the terminal.';
const $ = (id) => document.getElementById(id);

let state = null;
let chosenId = null; // the subtitle shown on this page
let followedId = null; // the last one Stremio loaded, as far as this page knows
let videoKey = null;
let pending = Promise.resolve(); // changes are sent one at a time, in order
let changes = 0;
let oldJobId; // a job that ended before this page or video was opened: not news
let starting = false;
let cancelling = null; // the id of the job being cancelled

async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(`/api${path}`, {
    method,
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) {
    const { code, message, hint } = data.error;
    throw Object.assign(new Error([message, hint].filter(Boolean).join(' ')), { code });
  }
  return data;
}

function show(id, visible) {
  $(id).hidden = !visible;
}

function setText(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

// Shows a message in one section and clears the others.
function say(text, isError = false, place = 'reset') {
  for (const name of ['auto', 'nudge', 'match', 'reset']) setText(`message-${name}`, name === place ? text : '');
  $(`message-${place}`).classList.toggle('error', isError);
}

function describeRefresh({ correction, upToDate }) {
  if (upToDate === true) return 'Stremio has loaded this timing.';
  if (upToDate === null && correction.revision === 0) return '';
  return 'To see this timing: in Stremio, turn subtitles Off, then pick this SubSync track again. ' +
    'If it still looks the same, close the video and reopen it.';
}

function renderPicker(subtitles) {
  const select = $('subtitle');
  const signature = JSON.stringify(subtitles.map(({ id, lang, release, hashMatch, correction }) =>
    [id, lang, release, hashMatch, correction.a, correction.b]));
  // Rebuilding an open list would close it, so only do it when it changed.
  if (select.dataset.signature !== signature) {
    select.dataset.signature = signature;
    select.replaceChildren(...Object.entries(LANGUAGE_NAMES).flatMap(([lang, name]) => {
      const matching = subtitles.filter((subtitle) => subtitle.lang === lang);
      if (matching.length === 0) return [];
      const group = document.createElement('optgroup');
      group.label = name;
      group.append(...matching.map((subtitle) => {
        const { a, b } = subtitle.correction;
        const notes = [subtitle.hashMatch && 'matches your file', (a !== 1 || b !== 0) && 'corrected'].filter(Boolean);
        return new Option(subtitle.release + (notes.length ? ` (${notes.join(', ')})` : ''), subtitle.id);
      }));
      return [group];
    }));
  }
  select.value = chosenId;
}

function render() {
  const { video, subtitles, selectedId, sourceError } = state;
  show('loading', false);
  show('empty', !video);
  show('ready', Boolean(video));
  if (!video) return;

  const key = `${video.type}/${video.id}`;
  const isNewVideo = key !== videoKey;
  if (isNewVideo) {
    if (state.job && state.job.status !== 'running') oldJobId = state.job.id;
    videoKey = key;
    followedId = null;
    chosenId = null;
    say('');
  }
  if (selectedId && selectedId !== followedId) {
    followedId = selectedId;
    chosenId = selectedId;
  }
  if (!subtitles.some(({ id }) => id === chosenId)) chosenId = subtitles[0]?.id ?? null;

  setText('video-name', video.name ?? video.filename ?? video.id);
  setText('filename', video.name && video.filename ? video.filename : '');
  show('source-error', Boolean(sourceError));
  setText('source-error', sourceError ? `${sourceError} Reopen the video in Stremio to try again.` : '');
  show('no-subtitles', subtitles.length === 0 && !sourceError);
  show('picker', subtitles.length > 0);
  show('controls', subtitles.length > 0);
  if (subtitles.length === 0) return;

  renderPicker(subtitles);
  const subtitle = subtitles.find(({ id }) => id === chosenId);
  const { correction } = subtitle;
  if (!selectedId) setText('in-use', 'Pick a SubSync subtitle in Stremio and it is selected here too.');
  else setText('in-use', chosenId === selectedId ? 'This is the last SubSync subtitle Stremio loaded.' : 'Stremio last loaded a different SubSync subtitle.');

  setText('offset', describeOffset(correction));
  setText('speed', describeSpeed(correction));
  show('release-warning', correction.otherRelease);
  const refresh = describeRefresh(subtitle);
  show('refresh', refresh !== '');
  setText('refresh', refresh);
  $('undo').disabled = !correction.canUndo;
  $('reset').disabled = correction.a === 1 && correction.b === 0;
  renderAuto();
  match.show(chosenId, isNewVideo);
}

function describeJobSubtitle({ subId }) {
  if (subId === chosenId) return '';
  const subtitle = state.subtitles.find(({ id }) => id === subId);
  if (!subtitle) return 'This is for a subtitle of another video.';
  return `This is for another subtitle, not the one selected above: ${LANGUAGE_NAMES[subtitle.lang]}, ${subtitle.release}`;
}

function renderAuto() {
  const tools = state.tools ?? { ffmpeg: true, ffsubsync: true }; // null: not checked yet
  const job = state.job && state.job.id !== oldJobId ? state.job : null;
  const running = job?.status === 'running';
  const focused = document.activeElement;
  const lostFocus = ['auto-running', 'auto-result'].find((id) => $(id).contains(focused));

  const missing = !tools.ffmpeg || !tools.ffsubsync;
  show('auto-missing', missing);
  show('missing-ffmpeg', !tools.ffmpeg);
  show('missing-ffsubsync', !tools.ffsubsync);
  $('auto-fields').disabled = missing;
  $('auto-start').disabled = running;
  // A job started in another window must not take away a field in use.
  show('auto-form', !running || $('auto-form').contains(focused));

  show('auto-running', running);
  show('auto-result', Boolean(job) && !running);
  if (running) renderRunning(job);
  else if (job) renderResult(job);
  if (!job) setText('auto-live', '');

  if (lostFocus && $(lostFocus).hidden) {
    $(running ? 'auto-running' : job ? 'auto-result' : 'link').focus();
  }
}

function renderRunning(job) {
  const { stage, progress } = job;
  setText('auto-stage', STAGES[stage] ?? 'Working');
  setText('auto-percent', progress === null ? '' : `${Math.round(progress * 100)}%`);
  if (progress === null) $('auto-progress').removeAttribute('value');
  else $('auto-progress').value = progress;
  setText('auto-running-for', describeJobSubtitle(job) || 'When it finishes, the result replaces the current timing.');
  // Not disabled, because that would drop the focus.
  $('auto-cancel').setAttribute('aria-disabled', String(cancelling === job.id));
  setText('auto-cancel', cancelling === job.id ? 'Cancelling…' : 'Cancel');
  setText('auto-live', `Auto-sync: ${STAGES[stage] ?? 'Working'}.`);
}

function renderResult(job) {
  const { status, error, result } = job;
  const done = status === 'done';
  const failed = status === 'failed';
  const title = done ? 'Auto-sync finished' : failed ? 'Auto-sync failed' : 'Auto-sync cancelled';
  const correction = state.subtitles.find(({ id }) => id === job.subId)?.correction;
  const inUse = done && correction && correction.a === result.a && correction.b === result.b;

  let text = 'The timing did not change.';
  if (done) text = `It found: ${describeOffset(result)}.`;
  else if (failed) text = [error?.message, error?.hint].filter(Boolean).join(' ') || text;

  let next = '';
  if (done && !correction) next = 'Open that video again to check it.';
  else if (done && !inUse) next = correction.canUndo ? 'You have changed the timing since.' : 'This result is no longer in use.';
  else if (done) {
    next = 'Check it in Stremio: turn subtitles Off, pick this SubSync track again, and watch a line near the start and one near the end. ' +
      (correction.canUndo ? 'If it is wrong, undo it here.' : 'If it is wrong, reset to the original below.');
  }

  setText('auto-result-title', title);
  $('auto-result-title').classList.toggle('error', failed);
  setText('auto-result-for', describeJobSubtitle(job));
  setText('auto-result-text', text);
  setText('auto-result-speed', done ? describeSpeed(result) : '');
  setText('auto-result-next', next);
  show('auto-undo', Boolean(done && correction));
  $('auto-undo').disabled = !inUse || !correction.canUndo;
  setText('auto-live', `${title}. ${text}`);
}

async function refresh() {
  const before = changes;
  try {
    const next = await request('/state');
    show('offline', false);
    // Skip an answer that was overtaken by a change made meanwhile.
    if (before !== changes) return;
    if (!state && next.job && next.job.status !== 'running') oldJobId = next.job.id;
    state = next;
  } catch {
    show('loading', false);
    show('offline', true);
    return;
  }
  render();
}

async function poll() {
  try {
    await refresh();
  } finally {
    setTimeout(poll, POLL_MS);
  }
}

function change(action, body, place, id = chosenId) {
  const button = document.activeElement;
  changes += 1;
  pending = pending.then(async () => {
    try {
      const updated = await request(`/subtitles/${id}/${action}`, body);
      state.subtitles = state.subtitles.map((subtitle) => (subtitle.id === id ? updated : subtitle));
      changes += 1;
      render();
      const verb = { undo: 'Undone.', reset: 'Reset.' }[action] ?? 'Saved.';
      say(`${verb} Now: ${describeOffset(updated.correction)}.`, false, place);
    } catch (error) {
      say(error instanceof TypeError ? `The change was not saved. ${OFFLINE}` : error.message, true, place);
    }
    // A button that has just been disabled cannot keep the focus.
    if (button.disabled && [button, document.body].includes(document.activeElement)) {
      $(`message-${place}`).focus();
    }
  });
  return pending;
}

function fieldError(id, text) {
  setText(`${id}-error`, text);
  $(id).setAttribute('aria-invalid', String(text !== ''));
}

async function startAuto() {
  const url = $('link').value.trim();
  const track = latinDigits($('track').value.trim());
  const badTrack = track !== '' && !/^[1-9]\d?$/.test(track);
  fieldError('link', url ? '' : 'Paste the stream link first.');
  fieldError('track', badTrack ? 'Type a whole number, starting from 1.' : '');
  if (badTrack) $('track-details').open = true;
  if (!url || badTrack) return $(url ? 'track' : 'link').focus();

  say('');
  starting = true;
  setText('auto-start', 'Starting…');
  try {
    const job = await request('/jobs', { subId: chosenId, url, ...(track && { audioTrack: Number(track) - 1 }) });
    changes += 1;
    state.job = job;
    $('link').value = '';
    const move = $('auto-form').contains(document.activeElement);
    if (move) document.activeElement.blur();
    render();
    if (move) $(job.status === 'running' ? 'auto-running' : 'auto-result').focus();
  } catch (error) {
    const place = error.code === 'bad_audio_track' ? 'track' : 'link';
    if (place === 'track') $('track-details').open = true;
    fieldError(place, error instanceof TypeError ? OFFLINE : error.message);
    await refresh();
  } finally {
    starting = false;
    setText('auto-start', 'Start');
  }
}

async function cancelAuto() {
  if (cancelling) return;
  const { id } = state.job;
  cancelling = id;
  renderAuto();
  try {
    await request(`/jobs/${id}`, undefined, 'DELETE');
    fieldError('link', '');
  } catch (error) {
    fieldError('link', error instanceof TypeError ? OFFLINE : error.message);
  }
  changes += 1;
  await refresh();
  cancelling = null;
  renderAuto();
}

const match = createMatch({ request, change, say, offlineMessage: OFFLINE });

$('subtitle').addEventListener('change', (event) => {
  chosenId = event.target.value;
  say('');
  render();
});
document.querySelectorAll('[data-nudge]').forEach((button) => {
  const seconds = Number(button.dataset.nudge);
  button.addEventListener('click', () => change('nudge', { seconds }, 'nudge'));
});
$('undo').addEventListener('click', () => change('undo', {}, 'reset'));
$('reset').addEventListener('click', () => change('reset', {}, 'reset'));

$('auto-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!starting && state.job?.status !== 'running') startAuto();
});
$('auto-form').addEventListener('focusout', () => setTimeout(renderAuto));
$('link').addEventListener('input', () => fieldError('link', ''));
$('track').addEventListener('input', () => fieldError('track', ''));
$('auto-cancel').addEventListener('click', cancelAuto);
$('auto-undo').addEventListener('click', () => change('undo', {}, 'auto', state.job.subId));

$('address').value = `http://127.0.0.1:${location.port}/manifest.json`;
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('address').value);
    $('copy').textContent = 'Copied';
  } catch {
    $('address').select();
    $('copy').textContent = 'Press ⌘C';
  }
});

poll();
