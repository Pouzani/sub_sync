import type { Correction, Job, Language, State, SubtitleView, VideoView } from '../src/api-types';
import { $, setText, show } from './dom.js';
import { describeError, isOffline, withHint } from './errors.js';
import { describeOffset, describeSpeed, isOriginal, latinDigits } from './format.js';
import { createMatch } from './match.js';
import type { Place } from './match.js';
import { RequestError, request, type ChangeAction, type ChangeBodies } from './request.js';

const POLL_MS = 2000;
const LANGUAGE_NAMES: Record<Language, string> = { eng: 'English', fre: 'French', ara: 'Arabic' };
const STAGES: Record<Job['stage'], string> = {
  checking: 'Checking the link',
  extracting: 'Reading the audio from the video',
  syncing: 'Matching the speech to the subtitle',
};
const JOB_TITLES: Record<Job['status'], string> = {
  running: 'Auto-sync is running',
  done: 'Auto-sync finished',
  failed: 'Auto-sync failed',
  cancelled: 'Auto-sync cancelled',
};

const CHANGED: Record<ChangeAction, string> = {
  nudge: 'Saved.', 'one-point': 'Saved.', 'two-point': 'Saved.', undo: 'Undone.', reset: 'Reset.',
};

let state: State | null = null;
let chosenId: string | null = null; // the subtitle shown on this page
let followedId: string | null = null; // the last one Stremio loaded, as far as this page knows
let videoKey: string | null = null;
let pending: Promise<void> = Promise.resolve(); // changes are sent one at a time, in order
let changes = 0;
let oldJobId: string | undefined; // a job that ended before this page or video was opened: not news
let starting = false;
let cancelling: string | null = null; // the id of the job being cancelled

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
        const notes = [subtitle.hashMatch && 'matches your file', !isOriginal(subtitle.correction) && 'corrected'].filter(Boolean);
        return new Option(subtitle.release + (notes.length ? ` (${notes.join(', ')})` : ''), subtitle.id);
      }));
      return [group];
    }));
  }
  select.value = chosen;
}

// Chooses what Stremio plays now. Returns true when that is another video.
function followStremio({ job, selectedId }: State, video: VideoView): boolean {
  const key = `${video.type}/${video.id}`;
  const isNewVideo = key !== videoKey;
  if (isNewVideo) {
    if (job && job.status !== 'running') oldJobId = job.id;
    videoKey = key;
    followedId = null;
    chosenId = null;
    say('');
  }
  if (selectedId && selectedId !== followedId) {
    followedId = selectedId;
    chosenId = selectedId;
  }
  return isNewVideo;
}

function render() {
  if (!state) return;
  const { video, subtitles, selectedId, sourceError } = state;
  show('loading', false);
  show('empty', !video);
  show('ready', Boolean(video));
  if (!video) return;

  const isNewVideo = followStremio(state, video);
  const subtitle = findSubtitle(chosenId) ?? subtitles.at(0);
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
  $('reset', HTMLButtonElement).disabled = isOriginal(correction);
  renderAuto();
  match.show(subtitle.id, isNewVideo);
}

function findSubtitle(id: string | null): SubtitleView | undefined {
  return state?.subtitles.find((subtitle) => subtitle.id === id);
}

function describeJobSubtitle({ subId }: Job): string {
  if (subId === chosenId) return '';
  const subtitle = findSubtitle(subId);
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
  setText('auto-stage', STAGES[stage]);
  setText('auto-percent', progress === null ? '' : `${Math.round(progress * 100)}%`);
  if (progress === null) $('auto-progress').removeAttribute('value');
  else $('auto-progress', HTMLProgressElement).value = progress;
  setText('auto-running-for', describeJobSubtitle(job) || 'When it finishes, the result replaces the current timing.');
  // Not disabled, because that would drop the focus.
  $('auto-cancel').setAttribute('aria-disabled', String(cancelling === job.id));
  setText('auto-cancel', cancelling === job.id ? 'Cancelling…' : 'Cancel');
  setText('auto-live', `Auto-sync: ${STAGES[stage]}.`);
}

// What to do after an auto-sync that worked.
function describeNext(correction: Correction | undefined, inUse: boolean): string {
  if (!correction) return 'Open that video again to check it.';
  if (!inUse) return correction.canUndo ? 'You have changed the timing since.' : 'This result is no longer in use.';
  return 'Check it in Stremio: turn subtitles Off, pick this SubSync track again, and watch a line near the start and one near the end. ' +
    (correction.canUndo ? 'If it is wrong, undo it here.' : 'If it is wrong, reset to the original below.');
}

function renderResult(job: Job) {
  const { status, error, result } = job;
  const done = status === 'done';
  const failed = status === 'failed';
  const title = JOB_TITLES[status];
  const correction = findSubtitle(job.subId)?.correction;
  const inUse = done && result && correction && correction.a === result.a && correction.b === result.b;

  let text = 'The timing did not change.';
  if (done && result) text = `It found: ${describeOffset(result)}.`;
  else if (failed) text = error ? withHint(error) : text;

  setText('auto-result-title', title);
  $('auto-result-title').classList.toggle('error', failed);
  setText('auto-result-for', describeJobSubtitle(job));
  setText('auto-result-text', text);
  setText('auto-result-speed', done && result ? describeSpeed(result) : '');
  setText('auto-result-next', done ? describeNext(correction, Boolean(inUse)) : '');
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
      say(`${CHANGED[action]} Now: ${describeOffset(updated.correction)}.`, false, place);
    } catch (error) {
      say(isOffline(error) ? `The change was not saved. ${describeError(error)}` : describeError(error), true, place);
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
    fieldError(place, describeError(error));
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
    fieldError('link', describeError(error));
  }
  changes += 1;
  await refresh();
  cancelling = null;
  renderAuto();
}

const match = createMatch({ change, say });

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
    setText('copy', 'Copied');
  } catch {
    $('address', HTMLInputElement).select();
    setText('copy', 'Press ⌘C');
  }
});

poll();
