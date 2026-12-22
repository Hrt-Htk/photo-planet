# Game Backend Protocol (`server/src/game/`)

Protocol reference for the Photo Planet Geo/Time Guessr frontend.

## HTTP Endpoints

All `/api/game/*` routes are protected by the `pp_session` cookie when `APP_PASSWORD` is set (`401` if unauthenticated). `READ_ONLY_MODE=true` allows playing over WebSocket and reading `/api/game/*` endpoints (scores are saved automatically by the server on `game_over`) while blocking HTTP writes (`403`).

### `GET /api/game/lobby`
Returns the shared multiplayer lobby summary for the top `[ Explorer | Jouer (N) ]` switcher:
```json
{
  "open": true,
  "phase": "lobby",
  "playerCount": 2,
  "connectedCount": 2
}
```

### `GET /api/game/media/:roundToken`
Streams the active round's photo or video with `Range`/`206` support (`416` on invalid range).
- Response headers: `Cache-Control: no-store`, `Accept-Ranges: bytes`, `Content-Type`.
- Never sends `ETag`, `Last-Modified`, or `Content-Disposition`.
- Returns `404` when the token is unknown, skipped, or the round/game has ended.

### `GET /api/game/scores?mode=geo_time&limit=20`
Returns leaderboard rows from `game_scores` ordered by `total_score DESC, played_at DESC` (the server automatically saves each participant's score when `game_over` fires).
- `mode` (optional): `'geo_time' | 'time_only'`
- `limit` (optional): `1..100` (default `20`)
```json
{
  "scores": [
    {
      "id": 1,
      "playerName": "Alice",
      "mode": "geo_time",
      "rounds": 5,
      "totalScore": 42350,
      "avgDistanceKm": 14.2,
      "avgYearDiff": 0.6,
      "playedAt": "2026-12-22T18:30:00.000Z"
    }
  ]
}
```

## WebSocket (`GET /api/game/ws`)

Connect over `/api/game/ws` (Vite proxies `/api` with `ws: true`). On `1006`/auth failure, call `GET /api/config` to check `authenticated` before retrying.

### Player Colors (8)
```json
["#ff5d6c", "#79c8ff", "#ffd69a", "#62ad4f", "#e38aff", "#ff9f43", "#4deeea", "#ff7eb6"]
```

### Client -> Server Messages

| `type` | Fields | Who / When | Notes |
| --- | --- | --- | --- |
| `ping` | — | Any client | Answered with `pong`. The web client sends it every 10 s and reconnects if nothing comes back. The server also pings at WebSocket level and drops silent sockets. |
| `watch` | — | Pre-join client | Subscribes to live `room_state` updates for the shared `multi` room (e.g. to see players and taken colors in the lobby before joining). |
| `join` | `room?: 'multi' \| 'solo'`, `roomId?: string`, `name?: string`, `color?: string`, `playerToken?: string` | Any client | Pass `playerToken` (stored in `localStorage`, 4h TTL client-side; 5 min server disconnect retention) to reconnect. Otherwise `name` (1..24 chars) + `color` (unique in `multi`). `room: 'solo'` creates an isolated private room. |
| `update_settings` | `mode?: 'geo_time' \| 'time_only'`, `rounds?: number`, `includeVideos?: boolean` | Host, `lobby` | `rounds` in `1..20` (UI presets: `5`, `8`, `10`). |
| `start_game` | `mode?`, `rounds?`, `includeVideos?` | Host, `lobby` | Optional settings override; draws weighted event deck and starts round 1. |
| `submit_guess` | `lat?: number \| null`, `lon?: number \| null`, `year: number` | Active player, `guessing` | Client must confirm before sending. Final: a second `submit_guess` in the same round is rejected (`ALREADY_SUBMITTED`). `lat`/`lon` required in `geo_time`, ignored in `time_only`. |
| `ready` | — | Connected player, `reveal` | Marks player ready for the next round (or `game_over`). Advances immediately once all connected non-excluded active players are ready. |
| `vote_skip` | `vote?: boolean` | Active player, `guessing` | Votes (default `true`; pass `false` to retract) for a replacement photo or video at the same round number. When all connected active players have voted, clears partial guesses/votes, invalidates the old `roundToken`, and broadcasts a new `round_start` (solo: one tap). |
| `continue_without` | `playerId: string` | Host, `guessing` | Available only when every other connected active player has confirmed; the host cannot target themselves. Marks the waiting player excluded for this round (scores `0` and does not block reveal or advancing) and rejoins them on the next `round_start`. |
| `play_again` | — | Host, `finished` | Returns room to `lobby`, keeping connected players and session `usedMediaIds`. |
| `reset_lobby` | — | Host, any phase | Resets room to `lobby` and drops disconnected slots. |
| `leave` | — | Joined player | Voluntarily leaves room, frees color, transfers host if needed, and triggers auto-reveal/advance checks. The socket stays open. |

### Server -> Client Messages

| `type` | Payload | Notes |
| --- | --- | --- |
| `joined` | `{ roomId, roomType, playerId, playerToken, reconnected, waitingNextRound }` | Sent only to joining socket. Persist `playerToken` (and `roomId` for `solo`) for reconnects. |
| `room_state` | `{ roomId, roomType, phase, hostId, settings, round, totalRounds, yearRange, players, availableColors }` | `phase`: `'lobby' \| 'guessing' \| 'reveal' \| 'finished'`. `yearRange`: `{ min, max }` across eligible media. Each player: `{ id, name, color, isHost, connected, score, submitted, ready, votedSkip, excluded, waitingNextRound }`. |
| `round_start` | `{ round, totalRounds, mode, kind, mediaUrl }` | `kind`: `'photo' \| 'video'`. `mediaUrl`: `/api/game/media/<roundToken>`. Contains zero answer/file metadata. |
| `player_submitted` | `{ playerId }` | Sent when a player locks in a guess (no guess values revealed). |
| `skip_vote` | `{ playerId, voted }` | Sent when a player votes or retracts a vote for another photo (`vote_skip`). |
| `round_reveal` | `{ round, totalRounds, mode, kind, mediaUrl, answer, results }` | Sent when all connected active players have submitted. `answer`: `{ lat, lon, year, takenAt, placeName, eventName, cameraModel }`. `results`: `[{ playerId, name, color, guess, distanceKm, yearDiff, placeScore, yearScore, roundScore, totalScore }]`. |
| `player_ready` | `{ playerId }` | Sent when a player presses `ready` during `reveal`. |
| `game_over` | `{ mode, rounds, standings }` | Sent after the final round's reveal when all connected players are ready. `standings`: `[{ rank, playerId, name, color, totalScore, avgDistanceKm, avgYearDiff }]`. |
| `pong` | — | Reply to `ping`. |
| `error` | `{ code, message }` | Sent only to the offending client (`INVALID_NAME`, `INVALID_COLOR`, `COLOR_TAKEN`, `NOT_HOST`, `INVALID_PHASE`, `LATE_JOINER`, `ALREADY_SUBMITTED`, `INVALID_GUESS`, `NO_ELIGIBLE_MEDIA`, etc.). |

## Rules & Scoring

- **No timers / no force-reveal / no spectator mode / no awards or recap:** There is no force-reveal for anyone (host included); `round_reveal` happens only when every connected active player has submitted (or the host uses `continue_without` once all other connected active players have submitted). Next round (`round_start` / `game_over`) starts once every connected active non-excluded player has pressed `ready`. Disconnected players never block reveal or advancing; host disconnect auto-transfers host to the next connected player. (`vote_skip` replaces the old host-only `skip`: every connected active player must vote to replace the current round's photo/video.)
- **Late joiners:** Joining during `guessing` or `reveal` sets `waitingNextRound: true`; the player receives the current state to watch, cannot submit in the current round, does not block reveal, and becomes active on the next `round_start`.
- **Scoring:**
  - Place (`geo_time` only): `5000` if `distanceKm <= 1`, else `Math.round(5000 * Math.exp(-10 * distanceKm / 2000))`.
  - Year: `[5000, 4000, 3000, 2000, 1000, 500][Math.abs(guessYear - actualYear)] ?? 0`.
