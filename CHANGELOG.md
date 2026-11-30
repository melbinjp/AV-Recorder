# Changelog

Each release bumps the version in `js/version.js` and adds a section here. A test fails if they disagree.

## 2.3.0 (2026-11-30)

**Simplified**
- The settings panel is much shorter. Video quality is one choice: Smooth (720p), Standard (1080p, recommended) or Sharp (1440p), all at 30 fps. It replaces separate resolution, frame rate, quality and file format controls. Settings saved by an older version map to the nearest choice, and a first visit on a computer with 4 or fewer cores starts on Smooth.
- Now automatic, with no control: the file format (MP4 where the browser can), recording computer sound when it is shared, camera mirroring, the countdown beep, the teleprompter starting to scroll when you record, and the floating controls opening for screen recordings.
- Removed: the Save frame button on the control bar (use Save thumbnail after recording, or press S), the duplicate float button on the teleprompter toolbar, the bubble shape and corner pickers (drag the bubble instead), and the teleprompter speed, size, mirror and show checkboxes in the sidebar (the teleprompter toolbar has them).
## 2.2.2 (2026-11-30)

**Fixed**
- Saved videos froze for 1-2 seconds and played at 5-13 fps, and sound could go missing. Measured in Edge on a real screen: the live audio processor (2.2.0) and the off-thread video compositor (2.1.0) both stalled the recorder. Both are gone from the recording path, which is back to the 2.0 pipeline: the raw microphone track goes straight to the recorder, the Web Audio mixer is used only to combine computer sound or change a volume and holds only gain nodes, and Screen + Cam draws on the page with `captureStream()`. A camera take now plays back at its full frame rate with no freeze over 70 ms.
- The browser's own noise suppression and automatic volume are back on (2.2.0 turned them off and removed the controls), so quiet microphones are audible again.
- Noise cleaning (Clean background noise, Clean a video file) now always learns the noise from the clip itself. Saved room-hum profiles are deleted, because some were learned while someone was talking.

**Kept**
- The cached camera-bubble shadow, no blur behind the stage, and the 20 Hz meter, which removed the page lag without touching the recording path.

**Tests**
- A camera take must use the raw microphone track, have audible sound, and play back without a freeze over 400 ms. The Screen + Cam test checks that both mixed and cleaned recordings have audible sound.

## 2.2.1 (2026-11-29)

**Simplified & Automated**
- Replaced cryptic button labels (`Pop out`, `Prompter`, `Share`, `Photo`, `WAV`) with self-explanatory names (`Float teleprompter` / `Float controls` / `Dock window`, `Teleprompter`, `Change window`, `Save frame`, `Save thumbnail`, `Audio only (WAV)`).
- Turning the Teleprompter on in screen-capture preview now automatically floats the script and controls above other apps, with a `Script` toggle inside the floating window and a float button directly on the teleprompter bar.
- Removed 8 redundant audio and review checkboxes/sliders: voice polish, click/pop removal, `-1 dBFS` peak limiting, and non-voiced noise-floor rejection run automatically on every take and in one-click `Clean background noise` (even ignoring spoken words during room-hum calibration).

## 2.2.0 (2026-11-29)

**Added**
- Default-on Voice Priority Polish (`js/voice-studio.js`): removes sub-millisecond mouse, keyboard, and mouth clicks via vocal-contour crossfading, strips `<75 Hz` plosive pops and desk thumps, tames piercing sibilance spikes, smooths gain/mute transitions with exponential ramps, and limits sudden loud blasts at `-1.0 dBFS` with a 1.3ms lookahead brickwall limiter.

**Fixed**
- Speaker voice is no longer muffled or over-filtered when pattern noise cancellation is active. Replaced aggressive 78th-percentile / 2.8x subtraction and conflicting default browser WebRTC AGC/RNNoise settings with median noise-floor estimation plus a harmonic and vocal-SNR speech-presence lock that holds 1.0 unity gain across speaker harmonics while silencing pauses.

**Refactored**
- Split oversized monolithic files into small, focused modules for easier human and lightweight-agent maintenance: `css/base.css`, `css/stage.css`, `css/panels.css`, `style.css`; `js/app.js`, `js/app-pipeline.js`, `js/app-ui.js`; and `js/voice-studio.js`, `js/remux-webm.js`, `js/remux-mp4.js`, `js/audio-clean.js`.

## 2.1.0 (2026-11-29)

**Added**
- Audio mixer with independent Microphone volume (0–300%) and System/tab sound volume (0–300%) controls that adjust live before and during recording.
- Pattern noise cancellation for both live recordings and finished videos: sample 2.5 seconds of room noise (fan, AC, hum) or sample directly from a quiet moment in a saved video, then suppress that spectral pattern live via an `AudioWorklet` or offline via a background Worker (`Clean noise` / `Clean a video…`). Cleaning a saved WebM or MP4 copies the original video stream without re-encoding a single video frame.

**Performance**
- Moved video compositing (`Screen + Cam` and cropped camera modes) onto a dedicated Web Worker (`OffscreenCanvas` + `MediaStreamTrackProcessor`/`Generator`) with a cached bubble shadow sprite, eliminating main-thread per-frame Gaussian blur and canvas stalls.
- Removed continuous GPU `backdrop-filter` blur repaints behind the live video stage and throttled level-meter DOM updates to 20 Hz.

## 2.0.2 (2026-11-29)

**Fixed**
- Screen recordings no longer capture the Settings sidepanel, script box, library, header, mode tabs, footer, or stage teleprompter. During countdown, recording, and pause in screen modes, the recorder hides those panels on the main page. When a user shares an entire single monitor, floating controls and the teleprompter do not open onto the captured screen, and the app warns the user to share a window or tab instead.
- When floating controls are open and you toggle the teleprompter, the script moves into the floating window and resizes that window immediately.
- Added a Share button in preview for screen modes so you can switch from an entire screen to a window or tab in one click.
- Service worker network fetches now time out after 1.5 seconds and fall back to the local cache immediately when offline.

## 2.0.1 (2026-09-24)

**Fixed**
- Some WebM recordings were saved without a duration, so they could not be scrubbed. This happened when the first video frame arrived more than a second after recording started, as with a slow camera start or a busy phone. Chrome then splits the file header across chunks, starting with a single byte, and the header was only looked for in the first chunk. It is now found and patched wherever it falls, both when saving and when recovering after a crash.

## 2.0.0 (2026-09-24)

A rebuild focused on never losing a recording, on every device.

**Fixed**
- Safari, iPhone and iPad could not record at all: only WebM was requested, and their recorder makes MP4. Files are now named after what was actually recorded.
- Recording the screen with the microphone dropped one of the two sound sources. They are now mixed into one track.
- A crash, closed tab or dead battery lost the whole recording, and long recordings could run a phone out of memory.
- WebM files had no duration, so players and editors could not seek.
- Camera and microphone access was requested on page load, and failed outright on machines without a camera.

**Dependability**
- Recordings are written to the device every second and recovered on the next visit after a crash.
- If the browser's encoder fails mid-take, part 1 is saved and recording carries on as part 2.
- If device storage fails, recording falls back to memory. At a set limit it stops and saves, rather than risk the tab being killed.
- Saving can never hang on a stalled browser store, and nothing unconfirmed is lost.
- Warnings before and during recording when the device is running out of space.
- Screen recordings keep full frame rate while the tab is in the background.
- On phones: the screen stays awake, and an interrupted camera pauses the recording instead of recording a frozen picture.
- Works offline after one visit, and can be installed as an app.
- Help → Diagnostics: an on-device event log and capability report for bug reports.

**New**
- Screen + Cam with a draggable camera bubble.
- 9:16 and 1:1 framing for Shorts and Reels.
- Teleprompter.
- Floating controls that stay on top of other apps.
- Countdown, pause and mute.
- Resolution up to 4K, frame rate, quality and format settings.
- Level meter with volume.
- Still frames for thumbnails, and WAV export.
- A recordings library with share-to-app on phones.
- Keyboard shortcuts.

**Engineering**
- Split into focused modules. No build step and no runtime dependencies.
- Content-Security-Policy. No third-party requests besides the shared favicon.
- Browser tests (real recordings with fake devices), unit tests, lint, a size budget and consistency checks, run in CI on every pull request.
- 44 MB of unused icon fonts replaced by a 43 KB icon sprite.
