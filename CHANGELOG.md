# Changelog

Notable changes to the Centauri Carbon Dashboard are recorded here.

## Miscellaneous Changes

- Moved the chamber light toggle from the top right corner to the bottom left corner of the camera feed
- Moved the Stop, Resume and Pause buttons from the current job panel to the bottom corner of the camera feed outside fullscreen
- Paused the printer camera in background tabs so it doesn't compete with status updates on a weak Wi-Fi link, and gave a slow printer about a minute to answer before reconnecting
- Fixed serial number discovery failing on printers with a weak Wi-Fi link: the discovery service now keeps asking for about 6 seconds instead of 2
- Fixed the printer camera feed staying dark after a dropout: it now retries automatically with backoff while the printer is connected, and restarts when the network or tab comes back
- Added connection and camera diagnostics to the browser console (filter by `[Centauri`)
- Fixed the dashboard freezing on a dead printer link after being open for a while: unanswered heartbeats now trigger a reconnect, connection attempts time out, and it retries immediately when the network or tab comes back
- Fixed CC2 connections sometimes being refused after many reconnects by reusing one client ID per tab
- Fixed replay footage being deleted by a mid-print camera address change, a CC2 reconnect, a disconnected browser, or a browser using a local camera
- Fixed new recordings being refused after four finished replays
- Fixed saving Settings in Both view, remaining time showing 60 minutes, multi-day finish times, repeated CC2 commands being sent out of order, and reconnecting after browser back/forward navigation
- Blocked cross-site replay requests and stopped serving server source files
- Fixed Golden Snitch clipping in fullscreen
- Changed mobile fullscreen so camera fills entire screen
- Added golden snitch to Harry Potter theme progress bars
- Changed replay fps from 2 to 6
- Removed the visible scrollbar from redesigned fullscreen layout

## 0.8.0 (Current)

### Fixed

- Fixed typed temperature and fan targets being overwritten during a print before they could be sent
- Fixed CC1 serial detection closing a reopened Settings form or filling its ID into the CC2 fields
- Fixed a replay deletion being dropped if the printer disconnected while it was queued
- Fixed resumed recordings exceeding the four-at-once limit
- Fixed discovery ignoring a printer ID sent alongside an empty `Data` field

## 0.7.0

### Fixed

**Replay Recording & Playback**
- A camera address change during a print deleted the footage. This could also happen when a CC2 switched to its reported video URL.
- A CC2 partial status update arriving before the first full one could report an idle or unnamed print, ending or replacing the replay.
- A disconnected browser kept sending its old "printing" state, which could replace a just-finished replay.
- A second browser using a local camera could keep ending another browser's recording.
- If the next print had an unusable camera URL, the previous replay was deleted anyway.
- After four finished replays, new recordings were refused.
- A full disk or a non-ASCII camera path could break capture without a clear error.
- A slow camera hostname lookup blocked playback for everyone.
- Wrongly typed request fields weren't rejected cleanly.

**Security**
- Other websites could send replay commands, including delete, to your dashboard. Requests must now be JSON.
- nginx served the Python source, Docker files and tests to your network. These are now blocked.

**Dashboard**
- Saving Settings in Both view opened a hidden extra printer connection and left the panels on old settings.
- Settings opened in Both view could overwrite a panel's newer edits.
- Background reconnects cancelled serial detection or overwrote what you were typing.
- Corrupt browser storage stopped the page loading.
- Time remaining could show "1h 60m", distant finish times said "tomorrow", and progress could show "NaN%".
- Quick repeated CC2 commands, such as toggling the light, were sent in reverse order.
- Returning with the browser's back button left the dashboard offline.
- "Resuming" wasn't counted as an active print.
- Lock settings didn't sync between views, and unplugging a local camera showed no message.
- Offline mode was missing the CC2 library file.

**Behaviour Changes**
- After a detected disconnect, recording now stops after about 95 seconds instead of 155.
- Only the eight most recently used replays are kept, with up to four recording at once.
- A browser using a local camera no longer shows or updates the replay for a print in progress.

## 0.6.2

### Added

- Added Star Wars Theme

### Fixed

- Fixed caching issues that caused old data to stay present, rather than new data

## 0.6.1

### Added

- Added PWA files

## 0.6.0

### Added

- Added theme library (Harry Potter currently, more to come)

## 0.5.4

### Changed

- Moved the old/redesigned fullscreen layout switch from Settings to a compact icon button shown in desktop fullscreen
- Matched the chamber light button shape and styling to other header buttons
- Retained chamber light button as left most button

## 0.5.3

### Fixed

- View Replay button no longer visible in fullscreen after recording deleted
- Recordings now visible on other devices connected to the host

## 0.5.2

### Added

- Added replay panel to fullscreen view

## 0.5.1

### Added

- Retainment of local recording until next print

## 0.5.0

### Added

- Local print recording & replay

## 0.4.3

### Removed

- Removed Home functionality due to several bugs

## 0.4.2

### Added

- Added Home button to print controls panel

### Changed

- Changed text so that CONNECTED and LIVE are connected
- Increased padding around redesigned layout progress panel

### Removed

- Removed redundant "Connected. Receiving live printer status." message

## 0.4.1

### Changed

- Minor text change in settings panel

## 0.4.0

### Added

- Redesigned new desktop Fullscreen layout with toggle in settings to switch between current and redesigned layout
- Added toggle in settings for disabling changes of temperature and fans during a print

### Changed

- Implemented settings button back into Fullscreen mode
- Placed the chamber light toggle to the left of the Fullscreen buttons

### Removed

- Print control, temp control, and stats control toggles in settings. All panels are now constantly visible.

## 0.3.0

### Added

- Mobile specific layout

## 0.2.1

### Fixed

- LIVE badge in Fullscreen was covered by controls panel

## 0.2.0

## Added

- Added temperature/fan controls panel options

## Changed

- Increased transparency on print controls panel

## 0.1.9

## Added

- Added split view for monitoring CC1 and CC2 simultaneously
- Added Serial Number auto-discovery error message when running without docker

## 0.1.8

## Fixes

- CC1 Serial Number auto-discovery not functioning periodically

## 0.1.7

- Implemented EricReiche's nginx Docker Compose setup https://github.com/AJMakesStuff/Centauri-Dashboard/pull/1#issue-5446903916

## 0.1.6

### Added

- Implemented EricReiche's CC1 Serial Number auto discovery https://github.com/AJMakesStuff/Centauri-Dashboard/pull/2#issue-5446904148

## 0.1.5

### Added

- Added panel collapse toggles whilst in fullscreen

### Changed

- Changed print control icons

## 0.1.4

### Added

- Added ability to toggle between CC1 and CC2 if both printers are linked

### Fixed

- LAN only access code not visible while typing

### Changed

- Converted print controls to icon only

## 0.1.3

### Fixed

- localhost camera not showing when connecting via Xampp

## 0.1.2

### Added

- CC1/CC2 model selector and saved CC2 LAN access code.
- CC2 MQTT over WebSocket connection with authentication, registration, keepalives, request spacing, and reconnect cleanup.
- CC2 status, temperatures, camera, light, and pause/stop/resume support, including partial status updates and native progress/time estimates.
- Locally bundled MQTT.js 5.14.1 with its MIT license.
- Simulated protocol regression checks for CC1 and CC2. Live CC2 hardware verification remains outstanding.

### Fixed

- Custom camera URLs retain precedence over printer-reported URLs.
- Missing temperatures no longer render as zero degrees.
- Pause stays disabled during resuming.

## 0.1.1

### Changed

- Removed the Fullscreen and Settings text and replaced with icons
- Removed Cancel button and replaced with close icon on Settings panel

## 0.1.0

### Added

- Stop, Play (resume), and Pause buttons for the current print, with command acknowledgement handling and a response timeout.
- Saved visibility switches in Settings for print controls, temperatures, the entire stats panel, and the chamber light button.
- Animated shimmer on the filled progress bar, with support for reduced-motion preferences.
- README covering dashboard features, setup, usage, and troubleshooting.
- This changelog.

### Changed

- Changed text in dashboard GUI
- Renamed all files and browser cache
- Renamed Mainboard ID to Serial Number in settings panel
- Print controls overlay the camera's bottom-right corner in standard view and sit below the LIVE badge with spacing in fullscreen.
- The print-control panel displays only buttons, with command feedback retained for screen readers.
- Play is enabled only for a paused job. Controls are disabled without an active job, while disconnected, or while awaiting a command response; Pause is also disabled while paused or transitioning.
- Renamed Connection settings to Settings and changed its submit button from Connect to Save.
- Moved the chamber light toggle from the temperature panel to a small circular button in the camera's top-right corner.
- In fullscreen, the chamber light button appears directly to the right of Exit fullscreen and returns to the camera corner afterward.
- The stats layout expands job details to use the available width when temperatures are hidden.

### Fixed

- Status parsing accepts additional nested printer message formats.
- Non-status messages no longer clear displayed print information.
- A fullscreen failure no longer resets printer-control connection state.

### Validation

- JavaScript syntax and simulated checks covered print states, command handling, connection guards, and saved visibility preferences.
- Live printer operation has not been verified as part of these changes.
