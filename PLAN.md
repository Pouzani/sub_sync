# SubSync plan

Status: built. This is the original design, kept for reference.

## How it works

One Node process listens on `127.0.0.1:7000` and does three jobs: Stremio addon, corrected subtitle files, and control page.

1. You play a video. Stremio asks the addon for subtitles, which tells SubSync the title, filename and hash.
2. SubSync fetches the eng, fre and ara subtitles from OpenSubtitles v3 and returns them with its own URLs, labelled "SubSync".
3. You pick a SubSync track. Stremio fetches the file from SubSync, so the page knows which subtitle you are using.
4. You correct it on the page. SubSync saves the correction.
5. In Stremio, you turn subtitles Off and pick the track again. Stremio fetches the corrected file.

Every tool produces the same correction, `new = a * old + b`, always applied to the untouched original. This gives one timing model, exact reset, and one-step undo.

| Tool | Effect |
|---|---|
| Nudge | `b = b + step` |
| One-point | `b = heard - a * old` |
| Two-point | `a = (heard2 - heard1) / (old2 - old1)`, then `b` from the first point |
| Auto-sync | `a` and `b` as reported by ffsubsync (checked: matches its output file within 1 ms) |
| Reset | `a = 1`, `b = 0` |

Results below zero are clamped when the file is served, so nudging back loses nothing. `a` must be between 0.8 and 1.25.

## Decisions that came out of the research

- **Express 4 with the SDK's `getRouter`, not `serveHTTP`.** `serveHTTP` always listens on the whole network.
- **The control API is mounted before the SDK router.** The SDK opens CORS on everything after it. `/api` also checks `Host` and `Origin` and accepts JSON only.
- **Auto-sync runs in two steps.** ffmpeg extracts one audio track to a temporary 16 kHz WAV, then a small Python wrapper runs ffsubsync on it. ffsubsync can read a URL directly, but this gives clear errors, a choice of audio track, and keeps the link away from ffsubsync's logs.
- **ffsubsync can exit 0 with a wrong result.** SubSync uses its quality check, rejects empty results, shows the offset and speed it found, and keeps the previous correction one click away.
- **Subtitle ids stay stable and files are sent with `no-store`,** so reselecting a track gets the new timing.
- **French is requested as `fra`.** The live source uses `fra`, not `fre`. SubSync accepts both.
- **No hash-match promise.** The source has a field for it, but every result I saw was matched by title only. The picker shows release names instead, so you can choose the one closest to your file. The page shows a hash match if one ever appears.
- **The video name comes from Cinemeta,** Stremio's free title service, with the filename as fallback.
- **Install by pasting the manifest URL.** Stremio v5 rewrites `stremio://` links to https, which a local addon does not serve.

## API contract

Addon and subtitle routes (CORS open):

| Route | Returns |
|---|---|
| `GET /manifest.json` | Manifest: `subtitles`, `movie` and `series`, `idPrefixes: ["tt"]` |
| `GET /subtitles/:type/:id/:extra?.json` | `{subtitles:[{id,url,lang,label}], cacheMaxAge:0}` |
| `GET /sub/:subId.srt?v=n` | Latest corrected SRT, UTF-8, `no-store`. `v` is ignored |

Control routes (same origin only):

| Route | Body | Returns |
|---|---|---|
| `GET /api/state` | | State, polled every 2 s |
| `GET /api/subtitles/:subId/cues` | | `[{index,start,end,text}]`, original times in seconds |
| `POST /api/subtitles/:subId/nudge` | `{seconds}` | Correction |
| `POST /api/subtitles/:subId/one-point` | `{cue,heard}` | Correction |
| `POST /api/subtitles/:subId/two-point` | `{points:[{cue,heard},{cue,heard}]}` | Correction |
| `POST /api/subtitles/:subId/reset` | | Correction |
| `POST /api/subtitles/:subId/undo` | | Correction |
| `POST /api/jobs` | `{subId,url,audioTrack?}` | `202` and the job; `409` if one is running |
| `DELETE /api/jobs/:id` | | Cancelled job |

```
State      { tools: {ffmpeg, ffsubsync} or null until checked, video, subtitles, selectedId, job }
video      { type, id, name, filename, seenAt } or null
subtitle   { id, lang, label, release, hashMatch, correction }
Correction { a, b, method, updatedAt, canUndo, otherRelease }
job        { id, subId, status, stage, progress, error, result: {a, b} }
             status: running | done | failed | cancelled
             stage:  checking | extracting | syncing
error      { error: {code, message, hint} }
```

`subId` is a hash of the title id and the upstream subtitle id. It does not depend on filename or hash, because Stremio can ask twice per playback and keeps the first URL.

Corrections are saved per title and subtitle. A different release of the same film may need a different offset, so `otherRelease` makes the page warn you. Only a hash of the filename is saved.

## Files and ownership

No two agents edit the same file. The lead owns the contract, `package.json`, integration and the README.

| Owner | Files |
|---|---|
| Backend | `server.js`, `src/addon.js`, `src/api.js`, `src/source.js` (OpenSubtitles), `src/store.js` |
| Sync | `src/srt.js`, `src/timing.js`, `src/jobs.js`, `scripts/run_ffsubsync.py` |
| Frontend | `public/index.html`, `public/style.css`, `public/app.js` |
| QA | `test/qa/`. Reports issues, does not fix them |

Each owner writes unit tests in `test/` for their own files, with Node's built-in runner. Saved data goes in `data/`: one JSON file, written atomically, and the original SRT files.

Dependencies: `stremio-addon-sdk` 1.6.10 and `express` 4. Auto-sync also needs `ffmpeg` (Homebrew) and `ffsubsync` 0.5.1 in a private Python 3.12+ environment. Manual tools work without them.

## Build order

1. **Milestone 1:** addon, subtitle files, saved nudge and a basic page. Stop. You confirm it in your Stremio.
2. **Milestone 2:** backend, sync and frontend in parallel for the remaining features.
3. **QA:** fix critical and high issues, then test again.
4. **README,** then an install from it alone.

Milestone 1 also settles the open questions that need your Mac: the addon loads, reselecting refreshes, and ffmpeg can read a copied link during playback.

## Risks

| Risk | Plan |
|---|---|
| **Port 7000 is used by macOS AirPlay Receiver.** | Clear startup error with two fixes: turn AirPlay Receiver off, or start with `PORT=7001`. |
| **Auto-sync reads the whole video.** Audio is mixed in with the picture, so a 10 GB stream means about 10 GB of download, and may compete with playback. | Show progress and cancel. Default timeout 30 minutes, adjustable. |
| Stremio or its local server caches subtitles in a way the source does not show. | Test in milestone 1. Fallback: close and reopen the video. |
| Auto-sync fits the wrong speech or a different cut. | Quality check, visible result, undo. Offsets over 60 s are rejected. Different cuts need alass, which is a later approval. |
| A typed time is only as precise as the clock you read it from. | Accept decimals. Tell the user to finish with a nudge. Two-point works best with lines far apart. |
| Pasted links may hold tokens or point at local files. | Never log or save them. Accept http(s) only, restrict ffmpeg's protocols, no shell strings. Reject `magnet:` with an explanation. |
| Cancel leaves ffmpeg or temp files behind. | Kill the whole process group, then delete the job's own temp folder. |
| OpenSubtitles v3 changes, is down or limits requests. | Original files are kept on disk once fetched. The page shows a readable error. |

## Assumptions

- **Streams:** torrent, debrid and direct http(s) links are all in scope. The design is the same for each.
- **Stremio:** version 5 desktop app on your Mac, not web.stremio.com. Safari blocks a secure page from reaching a local addon.
- **alass:** not included.
