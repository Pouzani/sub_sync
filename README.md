# SubSync

Fixes out-of-sync subtitles in Stremio. SubSync is a small program on your Mac: Stremio gets its subtitles from it, and you correct the timing on a web page.

It finds English, French and Arabic subtitles for films and series that Stremio identifies by IMDb number. It is free, and only your own computer can connect to it.

## Install

You need [Node.js](https://nodejs.org) 20 or newer, the Stremio desktop app, and [Homebrew](https://brew.sh) for auto-sync.

1. Download SubSync once:

   ```
   git clone https://github.com/Pouzani/sub_sync.git ~/sub_sync
   ```

2. In Terminal, run this one command, and leave the window open while you watch:

   ```
   cd ~/sub_sync && npm start
   ```

   It installs whatever is missing and starts SubSync. The first time, the auto-sync tools (ffmpeg and ffsubsync) can take several minutes. Everything else works meanwhile.

3. Open http://127.0.0.1:7000 and copy the addon address it shows: `http://127.0.0.1:7000/manifest.json`
4. In Stremio, open Addons, choose Add addon, paste the address and install. You do this once.

Next time, the same command starts SubSync. It only installs what is missing.

If you run `npm audit`, it lists vulnerabilities in packages the Stremio SDK depends on. Do not run `npm audit fix --force`, because it installs a very old SDK.

## Use

1. Play a video in Stremio and pick a subtitle labelled "SubSync".
2. Open http://127.0.0.1:7000. It shows the video and that subtitle.
3. Correct the timing with one of the tools below.
4. **In Stremio, turn subtitles Off, then pick the same subtitle again.** Stremio only loads the new timing when you do this.

| Tool | Use it when |
|---|---|
| Auto-sync | You want SubSync to find the timing by listening to the video. |
| Nudge | The text is slightly early or late. |
| Match lines, one line | The text is off by the same amount all the way through. |
| Match lines, two lines | The text drifts further off as the video plays. Pick lines near the start and the end. |
| Reset | You want the original timing back. |

Corrections are saved by themselves. Undo takes back the last change.

### Auto-sync

1. In Stremio, choose **Copy stream link** from the stream's menu or the player's options menu. Do not use "Copy magnet link".
2. Paste it on the page and start. For a torrent, keep Stremio open.
3. Reload the subtitle in Stremio and check it at the start and near the end. If it is wrong, use Undo.

Auto-sync reads the whole video, so a 10 GB file means about 10 GB of download. It stops after 30 minutes. To allow more time, start with `SUBSYNC_TIMEOUT_MINUTES=60 npm start`.

It corrects a constant offset and a steady drift. It refuses a result it does not trust and changes nothing. That happens when the subtitle is more than 60 seconds off, or was made for a different cut, so that the offset jumps partway through. Try another subtitle then.

## Troubleshooting

| Problem | What to do |
|---|---|
| "Port 7000 is already in use" | AirPlay Receiver is probably using it: turn it off in System Settings > General > AirDrop & Handoff. Or run `PORT=7001 npm start`, use 7001 in every address, and install the addon again from the new address. Do not run two copies of SubSync at once. |
| The page says "No video yet" | Check that the SubSync addon is installed, then close the video and reopen it. |
| No SubSync subtitles in Stremio | Check that SubSync is running, then reopen the video. Some videos have no English, French or Arabic subtitles. |
| The timing did not change | Turn subtitles Off and pick the SubSync subtitle again. If that is not enough, close the video and reopen it. |
| "Saved for a different release" | You corrected this subtitle with another copy of the video. Check the timing, or reset it. |
| Auto-sync is not ready | Look at the lines starting with `[setup]` in the terminal window. Press Control+C and run `npm start` again to retry. |
| Auto-sync cannot reach the link | Links expire. Play the video again and copy a new one. |
| It does not work on web.stremio.com | Use the desktop app. Browsers can block a website from reaching a program on your computer. |

## Good to know

- Your corrections and the original subtitles are in the `data` folder. To start over, stop SubSync and delete that folder.
- Stream links can contain private tokens. SubSync never saves or logs them. While auto-sync runs, the link is visible to other programs on your Mac in the list of running processes.
- Subtitles come from Stremio's OpenSubtitles v3 service and titles from its Cinemeta service, so both see which title you are watching, as with Stremio's own addons.
- To stop SubSync, press Control+C in its window. To remove it, uninstall the addon in Stremio and delete this folder.
- SubSync is written in TypeScript: the server is in `src`, the page in `web`. `npm start` compiles both into `dist`. The small part that calls ffsubsync is Python, because ffsubsync is.
- Run the tests with `npm test`.
