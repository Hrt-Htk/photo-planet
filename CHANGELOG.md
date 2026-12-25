# Changelog

All notable changes to Photo Planet. Versions follow
[Semantic Versioning](https://semver.org/); each release is published as the
container image `ghcr.io/joecrockett5/photo-planet:<version>`.

## [Unreleased]

- Game: a running game waits up to a minute for a player who switched to another app or
  locked their phone, instead of going on without them.
- Game: a countdown for each round (none, 30, 60 or 90 seconds, chosen in the lobby; 60 by
  default in multiplayer). At zero, the pin and year on screen are sent as they are.
- The globe now turns on the login screen, as on the welcome screen.
- Map: dragging a zoomed-in map no longer makes its pixels shimmer, and place names
  stay until they leave the screen.
- Detailed map tiles (optional): place `world.pmtiles`, `detail.pmtiles`, and
  `terrain.pmtiles` in `DATA_DIR/maps` to zoom smoothly from the pixel planet
  down to towns, roads, rivers, terrain relief and houses, with town labels and
  OpenStreetMap / Mapterhorn credits. Country borders stay visible when zoomed in.
- Game: can be limited to photos and videos showing chosen people, read from an
  Immich server that scanned the same library (`npm run people`). With `--related`, also
  photos of the same event or town, except at home. Explore keeps everything.
- Result screen: the globe frames the real place and every guess, near or far.
- Library import: a place set by hand for one photo now wins over the camera's GPS.
- Library import: an event can set its real `year`, used when its items have no date
  or a date in another year.
- Game: a player who opens another page in the same tab no longer holds up the round, and
  someone who joins after everyone else left plays at once.

## [1.1.0] - 2026-11-22

### Added

- **Near-duplicate detection.** Photos and videos are recognised by what they
  look like, not their filename or bytes, so a WhatsApp copy (resized, metadata
  stripped) and its original are the same item. Upload the original and it
  replaces the copy; upload a copy of something already here and the better
  file is kept. The merged item keeps the best location (from the file's
  metadata over one placed by hand; the newer upload if both have one) and
  any capture date. A toast offers undo; removed copies are kept for 30 days.

## [1.0.0] - 2026-11-06

The first release.

### Added

- **A pixel-art planet** with real Earth geography (Natural Earth 1:10m land,
  1,355 lakes, the Caspian), dithered day/night shading, drifting clouds and a
  twinkling starfield. Drag to spin with a Google-Earth-style fling; scroll or
  pinch to zoom toward the pointer, deep enough that towns ~20km apart get
  their own pins.
- **Uploads** of photos (JPEG, PNG, HEIC/HEIF, WebP) and videos (MP4, MOV,
  WebM) by button or drag and drop; originals are kept untouched and
  duplicates are recognised.
- **Automatic placement** from EXIF and phone video location tags, with
  offline town names ("Osaka, Japan") from GeoNames.
- **Pins and galleries**: nearby photos cluster by zoom; tap a pin to fly to it
  and browse by day; full-screen viewer with swipe, keys and video playback.
- **Unplaced tray**: place photos by tapping the planet or typing a town,
  several at once; bulk delete.
- **Uploads feed**: everything newest first, by the day it was uploaded.
- **Browser-friendly copies**: thumbnails, HEIC → JPEG (native or bundled
  WebAssembly decoder), MOV/HEVC → H.264 MP4 with HDR tone-mapping.
- **Privacy**: one shared password with long-lived signed sessions; nothing is
  sent to third-party services.
- **Comfort settings**: reduce motion (on by default) and clear skies over
  photos, remembered per device; works as a phone home-screen app.
- **One container** for linux/amd64 and linux/arm64, all state in one volume.

[Unreleased]: https://github.com/joecrockett5/photo-planet/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/joecrockett5/photo-planet/releases/tag/v1.1.0
[1.0.0]: https://github.com/joecrockett5/photo-planet/releases/tag/v1.0.0
