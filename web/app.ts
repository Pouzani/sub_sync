import type { ApiError, CueView, Job, Language, State, SubtitleView } from '../src/api-types';
import { $, messageOf } from './dom.js';
import { describeOffset, describeSpeed, latinDigits } from './format.js';
import { createMatch } from './match.js';
import type { Place, PointInput } from './match.js';

const POLL_MS = 2000;
const LANGUAGE_NAMES: Record<Language, string> = { eng: 'English', fre: 'French', ara: 'Arabic' };
const STAGES: Record<Job['stage'], string> = {
  checking: 'Checking the link',
  extracting: 'Reading the audio from the video',
  syncing: 'Matching the speech to the subtitle',
};
const OFFLINE = 'SubSync is not running. Start it again in the terminal.';

// What each change sends.
interface ChangeBodies {
  nudge: { seconds: number };
  'one-point': PointInput;
  'two-point': { points: PointInput[] };
  undo: Record<string, never>;
  reset: Record<string, never>;
}
type ChangeAction = keyof ChangeBodies;

interface JobRequest {
  subId: string | null;
  url: string;
  audioTrack?: number;
}

// An answer from the server that says what went wrong.
class RequestError extends Error {
  readonly code: string;

  constructor({ code, message, hint }: ApiError) {
    super([message, hint].filter(Boolean).join(' '));
    this.code = code;
  }
}

let state: State | null = null;
let chosenId: string | null = null; // the subtitle shown on this page
let followedId: string | null = null; // the last one Stremio loaded, as far as this page knows
let videoKey: string | null = null;
let pending: Promise<void> = Promise.resolve(); // changes are sent one at a time, in order
let changes = 0;
let oldJobId: string | undefined; // a job that ended before this page or video was opened: not news
let starting = false;
let cancelling: string | null = null; // the id of the job being cancelled

function isFailure(data: unknown): data is { error: ApiError } {
  if (typeof data !== 'object' || data === null || !('error' in data)) return false;
  const { error } = data;
  return typeof error === 'object' && error !== null &&
    'code' in error && typeof error.code === 'string' && 'message' in error && typeof error.message === 'string';
}

// What the control API answers to each request. The page comes from the same
// server, so the shape of a successful answer is not checked again here.
async function request(path: '/state'): Promise<State>;
async function request(path: `/subtitles/${string}/cues`): Promise<{ cues: CueView[] }>;
async function request(path: '/jobs', body: JobRequest): Promise<Job>;
async function request(path: `/jobs/${string}`, body: undefined, method: 'DELETE'): Promise<Job>;
async function request(path: `/subtitles/${string}/${ChangeAction}`, body: ChangeBodies[ChangeAction]): Promise<SubtitleView>;
async function request(path: string, body?: object, method = body === undefined ? 'GET' : 'POST'): Promise<unknown> {
  const response = await fetch(`/api${path}`, {
    method,
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    if (!isFailure(data)) throw new TypeError('This answer did not come from SubSync.');
    throw new RequestError(data.error);
  }
  return data;
}

function show(id: string, visible: boolean) {
  $(id).hidden = !visible;
}

function setText(id: string, text: string) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

// Shows a message in one section and clears the others.
function say(text: string, isError = false, place: Place = 'reset') {
  for (const name of ['auto', 'nudge', 'match', 'reset']) setText(`message-${name}`, name === place ? text : '');
  $(`message-${place}`).classList.toggle('error', isError);
}

function describeRefresh({ correction, upToDate }: SubtitleView): string {
  if (upToDate === true) return 'Stremio has loaded this timing.';
  if (upToDate === null && correction.revision === 0) return '';
  return 'To see this timing: in Stremio, turn subtitles Off, then pick this SubSync track again. ' +
    'If it still looks the same, close the video and reopen it.';
}

function renderPicker(subtitles: SubtitleView[], chosen: string) {
  const select = $('subtitle', HTMLSelectElement);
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
  select.value = chosen;
}

function render() {
  if (!state) return;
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
  const subtitle = subtitles.find(({ id }) => id === chosenId) ?? subtitles.at(0);
  chosenId = subtitle?.id ?? null;

  setText('video-name', video.name ?? video.filename ?? video.id);
  setText('filename', video.name && video.filename ? video.filename : '');
  show('source-error', Boolean(sourceError));
  setText('source-error', sourceError ? `${sourceError} Reopen the video in Stremio to try again.` : '');
  show('no-subtitles', subtitles.length === 0 && !sourceError);
  show('picker', subtitles.length > 0);
  show('controls', subtitles.length > 0);
  if (!subtitle) return;

  renderPicker(subtitles, subtitle.id);
  const { correction } = subtitle;
  if (!selectedId) setText('in-use', 'Pick a SubSync subtitle in Stremio and it is selected here too.');
  else setText('in-use', chosenId === selectedId ? 'This is the last SubSync subtitle Stremio loaded.' : 'Stremio last loaded a different SubSync subtitle.');

  setText('offset', describeOffset(correction));
  setText('speed', describeSpeed(correction));
  show('release-warning', correction.otherRelease);
  const refresh = describeRefresh(subtitle);
  show('refresh', refresh !== '');
  setText('refresh', refresh);
  $('undo', HTMLButtonElement).disabled = !correction.canUndo;
  $('reset', HTMLButtonElement).disabled = correction.a === 1 && correction.b === 0;
  renderAuto();
  match.show(subtitle.id, isNewVideo);
}

function describeJobSubtitle({ subId }: Job): string {
  if (subId === chosenId) return '';
  const subtitle = state?.subtitles.find(({ id }) => id === subId);
  if (!subtitle) return 'This is for a subtitle of another video.';
  return `This is for another subtitle, not the one selected above: ${LANGUAGE_NAMES[subtitle.lang]}, ${subtitle.release}`;
}

function renderAuto() {
  if (!state) return;
  const tools = state.tools ?? { ffmpeg: true, ffsubsync: true }; // null: not checked yet
  const job = state.job && state.job.id !== oldJobId ? state.job : null;
  const running = job?.status === 'running';
  const focused = document.activeElement;
  const lostFocus = ['auto-running', 'auto-result'].find((id) => $(id).contains(focused));

  const missing = !tools.ffmpeg || !tools.ffsubsync;
  show('auto-missing', missing);
  show('missing-ffmpeg', !tools.ffmpeg);
  show('missing-ffsubsync', !tools.ffsubsync);
  $('auto-fields', HTMLFieldSetElement).disabled = missing;
  $('auto-start', HTMLButtonElement).disabled = running;
  // A job started in another window must not take away a field in use.
  show('auto-form', !running || $('auto-form').contains(focused));

  show('auto-running', running);
  show('auto-result', Boolean(job) && !running);
  if (!job) setText('auto-live', '');
  else if (running) renderRunning(job);
  else renderResult(job);

  if (lostFocus && $(lostFocus).hidden) {
    $(running ? 'auto-running' : job ? 'auto-result' : 'link').focus();
  }
}

function renderRunning(job: Job) {
  const { stage, progress } = job;
  setText('auto-stage', STAGES[stage] ?? 'Working');
  setText('auto-percent', progress === null ? '' : `${Math.round(progress * 100)}%`);
  if (progress === null) $('auto-progress').removeAttribute('value');
  else $('auto-progress', HTMLProgressElement).value = progress;
  setText('auto-running-for', describeJobSubtitle(job) || 'When it finishes, the result replaces the current timing.');
  // Not disabled, because that would drop the focus.
  $('auto-cancel').setAttribute('aria-disabled', String(cancelling === job.id));
  setText('auto-cancel', cancelling === job.id ? 'Cancelling…' : 'Cancel');
  setText('auto-live', `Auto-sync: ${STAGES[stage] ?? 'Working'}.`);
}

function renderResult(job: Job) {
  const { status, error, result } = job;
  const done = status === 'done';
  const failed = status === 'failed';
  const title = done ? 'Auto-sync finished' : failed ? 'Auto-sync failed' : 'Auto-sync cancelled';
  const correction = state?.subtitles.find(({ id }) => id === job.subId)?.correction;
  const inUse = done && result && correction && correction.a === result.a && correction.b === result.b;

  let text = 'The timing did not change.';
  if (done && result) text = `It found: ${describeOffset(result)}.`;
  else if (failed) text = [error?.message, error?.hint].filter(Boolean).join(' ') || text;

  let next = '';
  if (done && !correction) next = 'Open that video again to check it.';
  else if (correction && done && !inUse) next = correction.canUndo ? 'You have changed the timing since.' : 'This result is no longer in use.';
  else if (correction && done) {
    next = 'Check it in Stremio: turn subtitles Off, pick this SubSync track again, and watch a line near the start and one near the end. ' +
      (correction.canUndo ? 'If it is wrong, undo it here.' : 'If it is wrong, reset to the original below.');
  }

  setText('auto-result-title', title);
  $('auto-result-title').classList.toggle('error', failed);
  setText('auto-result-for', describeJobSubtitle(job));
  setText('auto-result-text', text);
  setText('auto-result-speed', done && result ? describeSpeed(result) : '');
  setText('auto-result-next', next);
  show('auto-undo', Boolean(done && correction));
  $('auto-undo', HTMLButtonElement).disabled = !inUse || !correction.canUndo;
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

function change<Action extends ChangeAction>(action: Action, body: ChangeBodies[Action], place: Place, id = chosenId): Promise<void> {
  const button = document.activeElement;
  changes += 1;
  pending = pending.then(async () => {
    try {
      const updated = await request(`/subtitles/${id}/${action}`, body);
      if (state) state.subtitles = state.subtitles.map((subtitle) => (subtitle.id === id ? updated : subtitle));
      changes += 1;
      render();
      const verb = action === 'undo' ? 'Undone.' : action === 'reset' ? 'Reset.' : 'Saved.';
      say(`${verb} Now: ${describeOffset(updated.correction)}.`, false, place);
    } catch (error) {
      say(error instanceof TypeError ? `The change was not saved. ${OFFLINE}` : messageOf(error), true, place);
    }
    // A button that has just been disabled cannot keep the focus.
    if (button instanceof HTMLButtonElement && button.disabled &&
        (document.activeElement === button || document.activeElement === document.body)) {
      $(`message-${place}`).focus();
    }
  });
  return pending;
}

function fieldError(id: 'link' | 'track', text: string) {
  setText(`${id}-error`, text);
  $(id).setAttribute('aria-invalid', String(text !== ''));
}

async function startAuto() {
  const link = $('link', HTMLInputElement);
  const url = link.value.trim();
  const track = latinDigits($('track', HTMLInputElement).value.trim());
  const badTrack = track !== '' && !/^[1-9]\d?$/.test(track);
  fieldError('link', url ? '' : 'Paste the stream link first.');
  fieldError('track', badTrack ? 'Type a whole number, starting from 1.' : '');
  if (badTrack) $('track-details', HTMLDetailsElement).open = true;
  if (!url || badTrack) return $(url ? 'track' : 'link').focus();

  say('');
  starting = true;
  setText('auto-start', 'Starting…');
  try {
    const job = await request('/jobs', { subId: chosenId, url, ...(track && { audioTrack: Number(track) - 1 }) });
    changes += 1;
    if (state) state.job = job;
    link.value = '';
    const focused = document.activeElement;
    const move = focused instanceof HTMLElement && $('auto-form').contains(focused);
    if (move) focused.blur();
    render();
    if (move) $(job.status === 'running' ? 'auto-running' : 'auto-result').focus();
  } catch (error) {
    const place = error instanceof RequestError && error.code === 'bad_audio_track' ? 'track' : 'link';
    if (place === 'track') $('track-details', HTMLDetailsElement).open = true;
    fieldError(place, error instanceof TypeError ? OFFLINE : messageOf(error));
    await refresh();
  } finally {
    starting = false;
    setText('auto-start', 'Start');
  }
}

async function cancelAuto() {
  if (cancelling || !state?.job) return;
  const { id } = state.job;
  cancelling = id;
  renderAuto();
  try {
    await request(`/jobs/${id}`, undefined, 'DELETE');
    fieldError('link', '');
  } catch (error) {
    fieldError('link', error instanceof TypeError ? OFFLINE : messageOf(error));
  }
  changes += 1;
  await refresh();
  cancelling = null;
  renderAuto();
}

const match = createMatch({ request, change, say, offlineMessage: OFFLINE });

$('subtitle').addEventListener('change', () => {
  chosenId = $('subtitle', HTMLSelectElement).value;
  say('');
  render();
});
document.querySelectorAll('[data-nudge]').forEach((button) => {
  const seconds = Number(button.getAttribute('data-nudge'));
  button.addEventListener('click', () => change('nudge', { seconds }, 'nudge'));
});
$('undo').addEventListener('click', () => change('undo', {}, 'reset'));
$('reset').addEventListener('click', () => change('reset', {}, 'reset'));

$('auto-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!starting && state?.job?.status !== 'running') startAuto();
});
$('auto-form').addEventListener('focusout', () => setTimeout(renderAuto));
$('link').addEventListener('input', () => fieldError('link', ''));
$('track').addEventListener('input', () => fieldError('track', ''));
$('auto-cancel').addEventListener('click', cancelAuto);
$('auto-undo').addEventListener('click', () => {
  if (state?.job) change('undo', {}, 'auto', state.job.subId);
});

$('address', HTMLInputElement).value = `http://127.0.0.1:${location.port}/manifest.json`;
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('address', HTMLInputElement).value);
    $('copy').textContent = 'Copied';
  } catch {
    $('address', HTMLInputElement).select();
    $('copy').textContent = 'Press ⌘C';
  }
});

poll();
