import { api } from '../api';
import { motion } from '../motion';
import { clamp, DEG, enclosingCircle } from '../planet/geo';
import type { Scene } from '../scene';
import { h } from '../ui/dom';
import type { OverlayState } from '../ui/globe-overlay';
import { icon } from '../ui/icons';
import type { Toast } from '../ui/toast';
import { GameClient, loadGamePrefs, saveGamePrefs, type GameClientSnapshot } from './client';
import {
  COLOR_LABELS,
  PLAYER_COLORS,
  formatTakenDateFr,
  type GameMode,
  type GameScore,
  type LobbySummary,
  type PublicPlayer,
  type RoomStateMessage,
  type RoundRevealMessage,
  type RoundStartMessage,
} from './types';

export type AppScreen = 'welcome' | 'explorer' | 'lobby' | 'guess' | 'reveal' | 'leaderboard';

export interface GameUiCallbacks {
  getTitle: () => string;
  getClearClouds: () => boolean;
  isGalleryOpen: () => boolean;
  isFeedOpen: () => boolean;
  onToggleClearClouds: () => void;
  onToggleFeed: () => void;
  onEnterExplorer: () => Promise<void> | void;
  onScreenChange: (screen: AppScreen) => void;
}

const CONFIRM_ARM_MS = 3500;
/** Without a start time iOS shows a blank box instead of the first frame. */
const videoSrc = (url: string): string => `${url}#t=0.001`;

/** CSS px kept free around the pins on the result screen, for their name tags and the top buttons. */
const REVEAL_MARGIN = { x: 60, y: 90, yPhone: 125 };

export class GameUI {
  readonly hudTop: HTMLElement;
  private readonly brandTitle: HTMLElement;
  private readonly switcherEl: HTMLElement;
  private readonly swExplorerBtn: HTMLButtonElement;
  private readonly swJouerBtn: HTMLButtonElement;
  private readonly swBadge: HTMLSpanElement;
  private readonly cornerIcons: HTMLElement;
  private readonly feedBtn: HTMLButtonElement;
  private readonly motionBtn: HTMLButtonElement;
  private readonly cloudBtn: HTMLButtonElement;

  private readonly root: HTMLElement;
  private readonly zoomHud: HTMLElement;
  private readonly lightboxHost: HTMLElement;

  screen: AppScreen = 'welcome';
  private lobbyMode: 'solo' | 'multi' = 'multi';
  private playerName = '';
  private playerColor: string = PLAYER_COLORS[0];
  private soloSettings = { mode: 'geo_time' as GameMode, rounds: 5, includeVideos: true, roundSeconds: 0 };
  private lobbySummary: LobbySummary | null = null;

  // Per-round local guessing state
  private activeRoundUrl: string | null = null;
  private guessLat: number | null = null;
  private guessLon: number | null = null;
  private guessYear = 2015;
  private confirmArmed = false;
  private confirmTimer: number | undefined;
  private continueTargetId: string | null = null;
  private phonePhotoOpen = true;
  private readonly timerEl = h('strong.round-timer', { role: 'timer', hidden: true });
  private timeUpSentFor: string | null = null;
  private muted = true;

  // Reveal / Leaderboard / Lightbox state
  private activeRevealKey: string | null = null;
  private phoneRevealExpanded = false;
  private historyScores: GameScore[] = [];
  private historyLoadedKey: string | null = null;
  private lightbox: { kind: 'photo' | 'video'; src: string; caption: string } | null = null;
  private lightboxShown: GameUI['lightbox'] = null;
  private switchLeaveArmed = false;
  private switchLeaveTimer: number | undefined;

  // Persistent interactive elements we avoid recreating mid-interaction
  private lobbyNameInput: HTMLInputElement | null = null;
  private lobbyTopEl: HTMLElement | null = null;
  private lobbyBottomEl: HTMLElement | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private revealThumb: HTMLElement | null = null;
  private guessMediaKey: string | null = null;
  private guessMediaBox: HTMLElement | null = null;
  private guessHeadSlot: HTMLElement | null = null;
  private guessMediaSlot: HTMLElement | null = null;
  private guessDynamicEl: HTMLElement | null = null;
  private yearSliderEl: HTMLInputElement | null = null;
  private yearValEl: HTMLElement | null = null;

  constructor(
    parent: HTMLElement,
    readonly client: GameClient,
    private readonly scene: Scene,
    private readonly toast: Toast,
    private readonly cb: GameUiCallbacks,
  ) {
    const prefs = loadGamePrefs();
    this.playerName = prefs.name;
    this.playerColor = prefs.color;

    this.brandTitle = h('h1.brand-title', {}, '');
    this.swBadge = h('span.sw-badge', { hidden: true });
    this.swExplorerBtn = h(
      'button.sw-btn',
      { id: 'sw-explorer', type: 'button', onclick: () => void this.handleSwitchToExplorer() },
      'Explorer',
    );
    this.swJouerBtn = h(
      'button.sw-btn',
      { id: 'sw-jouer', type: 'button', onclick: () => void this.openPlay() },
      'Jouer',
      this.swBadge,
    );
    this.switcherEl = h('div.switcher', { role: 'tablist', 'aria-label': 'Mode', hidden: true }, this.swExplorerBtn, this.swJouerBtn);

    this.feedBtn = h(
      'button.icon-button.feed-toggle',
      { id: 'btn-feed', type: 'button', 'aria-label': 'Envois récents', title: 'Envois récents', onclick: () => this.cb.onToggleFeed() },
      icon('feed'),
    );
    this.motionBtn = h(
      'button.icon-button.motion-toggle',
      { id: 'btn-motion', type: 'button', onclick: () => motion.set(!motion.reduced) },
      icon('twinkle'),
    );
    this.cloudBtn = h(
      'button.icon-button.cloud-toggle',
      { id: 'btn-clouds', type: 'button', onclick: () => this.cb.onToggleClearClouds() },
      icon('cloud'),
    );
    this.cornerIcons = h('div.corner-buttons', {}, this.feedBtn, this.motionBtn, this.cloudBtn);

    this.hudTop = h(
      'header.app-hud-top',
      {},
      h('div.hud-left', {}, this.brandTitle, this.switcherEl),
      this.cornerIcons,
    );

    this.zoomHud = h(
      'div.zoom-hud',
      { 'aria-label': 'Raccourcis carte', hidden: true },
      h('button.zoom-btn', { type: 'button', 'data-fly': 'world', onclick: () => this.flyPreset('world') }, 'Monde'),
      h('button.zoom-btn', { type: 'button', 'data-fly': 'europe', onclick: () => this.flyPreset('europe') }, 'Europe'),
      h('button.zoom-btn', { type: 'button', 'data-fly': 'france', onclick: () => this.flyPreset('france') }, 'France'),
    );

    this.root = h('div.game-ui');
    this.lightboxHost = h('div');
    parent.append(this.hudTop, this.zoomHud, this.root, this.lightboxHost);

    this.client.subscribe((snap) => this.onClientUpdate(snap));
    this.client.onError = (_code, msg) => this.toast.show(msg, undefined, 3500);
    this.client.onSessionLost = () => {
      if (this.screen === 'welcome' || this.screen === 'explorer') return;
      this.setScreen('lobby');
      this.toast.show('Session expirée : rejoignez à nouveau', undefined, 3500);
    };
    window.setInterval(() => this.tickTimer(), 200);
    motion.onChange(() => this.syncHeader());
    addEventListener('resize', () => {
      if (this.screen !== 'explorer' && this.screen !== 'welcome') this.render();
    });
  }

  get isPhone(): boolean {
    return window.innerWidth < 720;
  }

  private franceZoom(): number {
    return Math.min(this.scene.control.maxZoom, Math.max(4.5, 480 / this.scene.baseRadius()));
  }

  flyPreset(preset: 'world' | 'europe' | 'france'): void {
    if (preset === 'world') this.scene.control.flyTo(22, 12, 1, 0.8);
    else if (preset === 'europe') this.scene.control.flyTo(46, 6, 2.3, 0.8);
    else this.scene.control.flyTo(46.5, 2.5, this.franceZoom(), 0.8);
  }

  async refreshLobbySummary(): Promise<void> {
    try {
      this.lobbySummary = await api.gameLobby();
      this.syncHeader();
      if (this.screen === 'welcome') this.renderWelcome();
    } catch {
      // ignore if offline or unauthenticated
    }
  }

  syncHeader(): void {
    this.brandTitle.textContent = this.cb.getTitle();

    const showSwitcher = this.screen !== 'welcome';
    this.switcherEl.hidden = !showSwitcher;
    const onExplorer = this.screen === 'explorer';
    this.swExplorerBtn.classList.toggle('active', onExplorer);
    this.swJouerBtn.classList.toggle('active', !onExplorer);

    if (!this.switchLeaveArmed) {
      this.swExplorerBtn.textContent = 'Explorer';
      this.swExplorerBtn.classList.remove('armed');
    }

    const snap = this.client.snap;
    const liveCount = snap.roomState?.roomType === 'multi'
      ? snap.roomState.players.filter((p) => p.connected).length
      : (this.lobbySummary?.connectedCount ?? 0);
    if (liveCount > 0) {
      this.swBadge.hidden = false;
      this.swBadge.textContent = ` (${liveCount})`;
    } else {
      this.swBadge.hidden = true;
    }

    const showCorners = this.screen === 'welcome' || this.screen === 'explorer';
    this.cornerIcons.hidden = !showCorners;
    this.feedBtn.classList.toggle('active', this.cb.isFeedOpen());
    this.feedBtn.setAttribute('aria-pressed', String(this.cb.isFeedOpen()));

    this.motionBtn.setAttribute('aria-pressed', String(motion.reduced));
    const motionLabel = motion.reduced
      ? 'Réduction des animations activée : planète et ciel immobiles (touche pour animer les étoiles et la planète)'
      : 'Animations activées (touche pour garder la planète et le ciel immobiles)';
    this.motionBtn.setAttribute('aria-label', motionLabel);
    this.motionBtn.title = motionLabel;

    const clearClouds = this.cb.getClearClouds();
    this.cloudBtn.setAttribute('aria-pressed', String(clearClouds));
    const cloudLabel = clearClouds
      ? 'Nuages écartés autour de tes photos (touche pour les garder partout)'
      : 'Nuages partout (touche pour les écarter autour de tes photos)';
    this.cloudBtn.setAttribute('aria-label', cloudLabel);
    this.cloudBtn.title = cloudLabel;

    this.syncZoomHud();
  }

  private syncZoomHud(): void {
    const rs = this.client.snap.roundStart;
    const show =
      (this.screen === 'explorer' && !this.cb.isGalleryOpen()) ||
      (this.screen === 'guess' && (!this.isPhone || (!this.phonePhotoOpen && rs?.mode === 'geo_time'))) ||
      this.screen === 'reveal';
    this.zoomHud.hidden = !show;
  }

  showWelcome(): void {
    this.setScreen('welcome');
    void this.refreshLobbySummary();
  }

  showExplorer(): void {
    this.setScreen('explorer');
  }

  async openPlay(): Promise<void> {
    if (this.screen === 'lobby' || this.screen === 'guess' || this.screen === 'reveal' || this.screen === 'leaderboard') {
      return;
    }
    this.setScreen('lobby');
    await this.connectLobby();
  }

  /** After logging in again: reopen the socket and lay the screen out anew (it was hidden). */
  async resume(): Promise<void> {
    if (this.screen === 'welcome' || this.screen === 'explorer') return;
    this.render();
    await this.connectLobby();
  }

  private async connectLobby(): Promise<void> {
    try {
      await this.client.openLobby();
      this.onClientUpdate(this.client.snap);
    } catch {
      this.toast.show('Impossible de se connecter au salon');
    }
  }

  private async handleSwitchToExplorer(): Promise<void> {
    if (this.screen === 'explorer') return;
    if (this.screen === 'guess' || this.screen === 'reveal') {
      if (!this.switchLeaveArmed) {
        this.switchLeaveArmed = true;
        this.swExplorerBtn.textContent = 'Quitter ?';
        this.swExplorerBtn.classList.add('armed');
        clearTimeout(this.switchLeaveTimer);
        this.switchLeaveTimer = window.setTimeout(() => {
          this.switchLeaveArmed = false;
          this.syncHeader();
        }, 3000);
        return;
      }
      clearTimeout(this.switchLeaveTimer);
      this.switchLeaveArmed = false;
      this.client.leave();
    } else if (this.client.snap.joined && this.screen === 'leaderboard') {
      this.client.leave();
    } else if (this.client.snap.joined && this.screen === 'lobby') {
      this.client.leave();
    }
    this.setScreen('explorer');
    await this.cb.onEnterExplorer();
  }

  private setScreen(next: AppScreen): void {
    const prev = this.screen;
    this.screen = next;
    if (prev !== next) {
      this.toast.hide();
      this.lobbyNameInput = null;
      this.lobbyTopEl = null;
      this.lobbyBottomEl = null;
      this.videoEl = null;
      this.revealThumb = null;
      this.lightbox = null;
      this.guessMediaKey = null;
      this.guessMediaBox = null;
      this.guessHeadSlot = null;
      this.guessMediaSlot = null;
      this.guessDynamicEl = null;
      this.yearSliderEl = null;
      this.yearValEl = null;
      this.continueTargetId = null;
    }
    this.syncHeader();
    this.render();
    this.cb.onScreenChange(next);
  }

  private onClientUpdate(snap: GameClientSnapshot): void {
    this.syncHeader();

    // Sync screen to server phase when joined (and not explicitly browsing Explorer/Welcome)
    if (snap.joined && snap.roomState && this.screen !== 'explorer' && this.screen !== 'welcome') {
      const phase = snap.roomState.phase;
      if (phase === 'lobby' && this.screen !== 'lobby') {
        this.setScreen('lobby');
        return;
      }
      if (phase === 'guessing' && snap.roundStart) {
        if (this.activeRoundUrl !== snap.roundStart.mediaUrl) {
          this.resetRoundLocalState(snap.roundStart, snap.roomState);
        }
        if (this.screen !== 'guess') {
          this.setScreen('guess');
          return;
        }
      }
      if (phase === 'reveal' && snap.roundReveal) {
        const key = `${snap.roundReveal.round}:${snap.roundReveal.mediaUrl}`;
        if (this.activeRevealKey !== key) {
          this.onEnterReveal(snap.roundReveal);
        }
        if (this.screen !== 'reveal') {
          this.setScreen('reveal');
          return;
        }
      }
      if (phase === 'finished' && snap.gameOver) {
        const key = `${snap.gameOver.mode}:${snap.gameOver.rounds}:${snap.gameOver.standings.map((s) => `${s.playerId}:${s.totalScore}`).join(',')}`;
        if (this.historyLoadedKey !== key) {
          this.historyLoadedKey = key;
          void this.loadHistoryScores(snap.gameOver.mode);
        }
        if (this.screen !== 'leaderboard') {
          this.setScreen('leaderboard');
          return;
        }
      }
    }

    if (this.screen === 'lobby' || this.screen === 'guess' || this.screen === 'reveal' || this.screen === 'leaderboard') {
      this.render();
    }
  }

  private resetRoundLocalState(rs: RoundStartMessage, room: RoomStateMessage): void {
    this.activeRoundUrl = rs.mediaUrl;
    this.guessLat = null;
    this.guessLon = null;
    const min = room.yearRange.min;
    const max = room.yearRange.max;
    this.guessYear = Math.round((min + max) / 2);
    this.disarmConfirm();
    this.continueTargetId = null;
    this.phonePhotoOpen = rs.mode === 'geo_time';
    this.muted = true;
    this.videoEl = null;
    this.lightbox = null;
  }

  private onEnterReveal(rev: RoundRevealMessage): void {
    this.activeRevealKey = `${rev.round}:${rev.mediaUrl}`;
    this.phoneRevealExpanded = false;
    this.continueTargetId = null;
    this.lightbox = null;
    this.fitRevealBounds(rev);
  }

  private fitRevealBounds(rev: RoundRevealMessage): void {
    const pts: Array<{ lat: number; lon: number }> = [];
    if (rev.answer.lat !== null && rev.answer.lon !== null) {
      pts.push({ lat: rev.answer.lat, lon: rev.answer.lon });
    }
    if (rev.mode === 'geo_time') {
      for (const r of rev.results) {
        if (r.guess && r.guess.lat !== null && r.guess.lon !== null) {
          pts.push({ lat: r.guess.lat, lon: r.guess.lon });
        }
      }
    }
    if (pts.length === 0) return;
    const { lat, lon, deg } = enclosingCircle(pts);
    // once the score panel is laid out: fit the circle in the part of the globe left free
    requestAnimationFrame(() => {
      if (this.screen !== 'reveal') return;
      const { width, height, cssPx } = this.scene.px;
      const off = this.computeGlobeOffset();
      const room = Math.min(
        width / 2 - Math.abs(off.x) - REVEAL_MARGIN.x / cssPx,
        height / 2 - Math.abs(off.y) - (this.isPhone ? REVEAL_MARGIN.yPhone : REVEAL_MARGIN.y) / cssPx,
      );
      const spread = clamp(deg, pts.length === 1 ? 1.5 : 0.02, 90);
      const radius = Math.max(20, room) / Math.sin(spread * DEG);
      this.scene.control.flyTo(lat, lon, Math.max(1, radius / this.scene.baseRadius()), 0.8);
    });
  }

  private async loadHistoryScores(mode: GameMode): Promise<void> {
    try {
      const res = await api.gameScores(mode, 6);
      this.historyScores = res.scores;
      if (this.screen === 'leaderboard') this.render();
    } catch {
      this.historyScores = [];
    }
  }

  /** Update the countdown; at zero, send the answer as it stands (the server closes the round just after). */
  private tickTimer(): void {
    const { roundStart: rs, roundEndsAt } = this.client.snap;
    this.timerEl.hidden = roundEndsAt === null;
    if (this.screen !== 'guess' || !rs || roundEndsAt === null) return;
    const left = Math.max(0, Math.ceil((roundEndsAt - Date.now()) / 1000));
    const text = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    if (this.timerEl.textContent !== text) this.timerEl.textContent = text;
    this.timerEl.classList.toggle('low', left <= 10);

    const me = this.getMe();
    if (left > 0 || !me || me.submitted || me.waitingNextRound || me.excluded) return;
    if (this.timeUpSentFor === rs.mediaUrl) return;
    const geo = rs.mode === 'geo_time';
    if (geo && (this.guessLat === null || this.guessLon === null)) return;
    if (this.client.submitGuess(geo ? this.guessLat : null, geo ? this.guessLon : null, this.guessYear)) {
      this.timeUpSentFor = rs.mediaUrl;
      this.toast.show('Temps écoulé : réponse envoyée', undefined, 2000);
    }
  }

  private disarmConfirm(): void {
    clearTimeout(this.confirmTimer);
    if (this.confirmArmed) {
      this.confirmArmed = false;
      const btn = document.getElementById('btn-validate');
      if (btn) {
        btn.textContent = 'Valider';
        btn.classList.remove('armed');
      }
    }
  }

  private armConfirm(): void {
    clearTimeout(this.confirmTimer);
    this.confirmArmed = true;
    const btn = document.getElementById('btn-validate');
    if (btn) {
      btn.textContent = 'Confirmer ?';
      btn.classList.add('armed');
    }
    this.confirmTimer = window.setTimeout(() => this.disarmConfirm(), CONFIRM_ARM_MS);
  }

  /** Called when the player taps the globe during `guess` in `geo_time` mode. */
  placeGuessPin(lat: number, lon: number): boolean {
    if (this.screen !== 'guess') return false;
    const rs = this.client.snap.roundStart;
    const me = this.getMe();
    if (!rs || rs.mode !== 'geo_time') return false;
    if (this.isPhone && this.phonePhotoOpen) return false;
    if (me?.waitingNextRound || me?.excluded) return false;
    if (this.isLockedIn()) {
      this.toast.show('Réponse confirmée et verrouillée', undefined, 1600);
      return true;
    }
    this.guessLat = lat;
    this.guessLon = lon;
    this.disarmConfirm();
    const hint = document.querySelector('.pin-hint');
    if (hint) hint.textContent = 'Épingle placée · touchez la planète pour déplacer';
    const dockHint = document.getElementById('dock-pin-hint');
    if (dockHint) dockHint.textContent = 'Épingle placée';
    this.scene.invalidate();
    return true;
  }

  private getMe(): PublicPlayer | null {
    const snap = this.client.snap;
    if (!snap.roomState || !snap.playerId) return null;
    return snap.roomState.players.find((p) => p.id === snap.playerId) ?? null;
  }

  private isLockedIn(): boolean {
    return Boolean(this.getMe()?.submitted);
  }

  getOverlayState(): OverlayState {
    const snap = this.client.snap;
    const rs = snap.roundStart;
    const rev = snap.roundReveal;
    const me = this.getMe();
    const showCities =
      this.screen === 'guess' ||
      this.screen === 'reveal' ||
      (this.screen === 'explorer' && !this.cb.isGalleryOpen());

    let bottomInset = 28;
    let topInset = this.isPhone ? 56 : 62;
    let rightPanelWidth = 0;

    if (!this.isPhone && (this.screen === 'guess' || this.screen === 'reveal')) {
      const panel = this.root.querySelector('.side-panel');
      if (panel) rightPanelWidth = panel.getBoundingClientRect().width;
    }
    if (this.isPhone && this.screen === 'guess') {
      const dock = this.root.querySelector('.phone-dock');
      if (dock) bottomInset = Math.max(28, window.innerHeight - dock.getBoundingClientRect().top + 18);
      topInset = 92;
    } else if (this.isPhone && this.screen === 'reveal') {
      const sheet = this.root.querySelector('.phone-reveal-sheet');
      if (sheet) bottomInset = Math.max(28, window.innerHeight - sheet.getBoundingClientRect().top + 18);
    } else if (this.isPhone && this.screen === 'explorer') {
      bottomInset = 86;
    }

    return {
      showCities,
      isPhone: this.isPhone,
      hideCitiesReason: this.isPhone && this.screen === 'guess' && this.phonePhotoOpen,
      guessPin:
        this.screen === 'guess' &&
        rs?.mode === 'geo_time' &&
        this.guessLat !== null &&
        this.guessLon !== null
          ? {
              name: me?.name ?? (this.playerName || 'Vous'),
              color: me?.color ?? this.playerColor,
              lat: this.guessLat,
              lon: this.guessLon,
            }
          : null,
      revealTarget:
        this.screen === 'reveal' && rev && rev.answer.lat !== null && rev.answer.lon !== null
          ? {
              label: rev.answer.placeName?.split(',')[0]?.trim() || 'Réponse',
              lat: rev.answer.lat,
              lon: rev.answer.lon,
            }
          : null,
      revealGuesses:
        this.screen === 'reveal' && rev && rev.mode === 'geo_time'
          ? rev.results
              .filter((r) => r.guess && r.guess.lat !== null && r.guess.lon !== null)
              .map((r) => ({
                name: r.name,
                color: r.color,
                lat: r.guess!.lat!,
                lon: r.guess!.lon!,
              }))
          : [],
      drawArcs: this.screen === 'reveal' && rev?.mode === 'geo_time',
      bottomInset,
      topInset,
      rightPanelWidth,
    };
  }

  /** Offset of the planet centre in art px so the globe sits beside any side panel / bottom sheet. */
  computeGlobeOffset(): { x: number; y: number } {
    const cssPx = this.scene.px.cssPx || 4;
    if (this.screen === 'lobby') {
      if (this.isPhone) {
        const sheet = this.root.querySelector('.lobby-sheet');
        const hPx = sheet ? sheet.getBoundingClientRect().height : window.innerHeight * 0.6;
        return { x: 0, y: -hPx / 2 / cssPx };
      }
      const panel = this.root.querySelector('.side-panel');
      const wPx = panel ? panel.getBoundingClientRect().width : Math.min(420, window.innerWidth * 0.4);
      return { x: -wPx / 2 / cssPx, y: 0 };
    }
    if (this.screen === 'guess') {
      if (this.isPhone) {
        if (this.phonePhotoOpen && this.client.snap.roundStart?.mode === 'geo_time') return { x: 0, y: 0 };
        const dock = this.root.querySelector('.phone-dock');
        const hPx = dock ? dock.getBoundingClientRect().height : 0;
        return { x: 0, y: -hPx / 2 / cssPx };
      }
      const panel = this.root.querySelector('.side-panel');
      const wPx = panel ? panel.getBoundingClientRect().width : Math.min(420, window.innerWidth * 0.4);
      return { x: -wPx / 2 / cssPx, y: 0 };
    }
    if (this.screen === 'reveal') {
      if (this.isPhone) {
        const sheet = this.root.querySelector('.phone-reveal-sheet');
        const hPx = sheet ? sheet.getBoundingClientRect().height : window.innerHeight * 0.34;
        return { x: 0, y: -hPx / 2 / cssPx };
      }
      const panel = this.root.querySelector('.side-panel');
      const wPx = panel ? panel.getBoundingClientRect().width : Math.min(420, window.innerWidth * 0.4);
      return { x: -wPx / 2 / cssPx, y: 0 };
    }
    return { x: 0, y: 0 };
  }

  handleKey(e: KeyboardEvent): boolean {
    if (this.lightbox && e.key === 'Escape') {
      this.lightbox = null;
      this.renderLightbox();
      return true;
    }
    return false;
  }

  render(): void {
    this.syncZoomHud();
    if (this.screen === 'welcome') {
      this.renderWelcome();
    } else if (this.screen === 'explorer') {
      this.root.replaceChildren();
    } else if (this.screen === 'lobby') {
      this.renderLobby();
    } else if (this.screen === 'guess') {
      this.renderGuess();
    } else if (this.screen === 'reveal') {
      this.renderReveal();
    } else if (this.screen === 'leaderboard') {
      this.renderLeaderboard();
    }
    this.syncRoundVideo();
    this.renderLightbox();
    requestAnimationFrame(() => this.cb.onScreenChange(this.screen));
  }

  // ------------------------------------------------------------------ 1a. Welcome

  private renderWelcome(): void {
    const count = this.lobbySummary?.connectedCount ?? 0;
    const note =
      count > 0
        ? this.lobbySummary?.phase && this.lobbySummary.phase !== 'lobby'
          ? `Partie en cours (${count} joueur${count > 1 ? 's' : ''})`
          : `${count} joueur${count > 1 ? 's' : ''} déjà dans le salon`
        : 'Solo ou multijoueur en direct';

    const card = h(
      'div.center-overlay',
      {},
      h(
        'section.px-card.welcome-card',
        { 'aria-label': 'Accueil' },
        h('h2.welcome-title', {}, this.cb.getTitle()),
        h('p.welcome-sub', {}, 'Souvenirs sur la planète'),
        h(
          'div.welcome-actions',
          {},
          h(
            'button.px-btn',
            {
              id: 'btn-go-explorer',
              type: 'button',
              onclick: () => {
                this.setScreen('explorer');
                void this.cb.onEnterExplorer();
              },
            },
            'Explorer',
          ),
          h(
            'button.px-btn.primary',
            { id: 'btn-go-play', type: 'button', onclick: () => void this.openPlay() },
            'Jouer',
          ),
        ),
        h('p.welcome-note', {}, note),
      ),
    );
    this.root.replaceChildren(card);
  }

  // ------------------------------------------------------------------ 2. Salon

  private renderLobby(): void {
    const snap = this.client.snap;
    if (snap.joined && snap.roomType) {
      this.lobbyMode = snap.roomType;
    }

    if (!this.lobbyNameInput || !this.lobbyTopEl || !this.root.querySelector(this.isPhone ? '.lobby-sheet' : '.side-panel')) {
      this.lobbyNameInput = h('input.px-input', {
        id: 'lob-name',
        type: 'text',
        maxlength: '24',
        placeholder: 'Prénom',
        value: this.playerName,
      });
      this.lobbyNameInput.addEventListener('input', () => {
        this.playerName = this.lobbyNameInput!.value;
        saveGamePrefs(this.playerName, this.playerColor);
      });
      this.lobbyNameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.handleLobbyPrimaryAction();
        }
      });

      // The input is never moved after this (that would close the phone keyboard):
      // updates only refill the slots around it.
      this.lobbyTopEl = h('div.lobby-slot');
      this.lobbyBottomEl = h('div.lobby-slot');
      const nameBlock = h('div', {}, h('div.sec-title', {}, 'Votre prénom'), this.lobbyNameInput);
      const shellClass = this.isPhone ? 'section.lobby-sheet' : 'aside.side-panel';
      const shell = h(
        shellClass,
        { 'aria-label': 'Salon de jeu' },
        h('div.lobby-dynamic', {}, this.lobbyTopEl, nameBlock, this.lobbyBottomEl),
      );
      this.root.replaceChildren(shell);
    }

    const room = snap.roomState;
    const isJoinedMulti = snap.joined && snap.roomType === 'multi';
    const isHost = isJoinedMulti ? room?.hostId === snap.playerId : true;
    const settings = this.lobbyMode === 'multi' && room ? room.settings : this.soloSettings;
    const takenColors = new Set(
      this.lobbyMode === 'multi' && room
        ? room.players.filter((p) => p.id !== snap.playerId).map((p) => p.color)
        : [],
    );

    if (takenColors.has(this.playerColor)) {
      const firstFree = PLAYER_COLORS.find((c) => !takenColors.has(c));
      if (firstFree) this.playerColor = firstFree;
    }

    const segRow = h(
      'div.seg-row',
      { role: 'tablist', 'aria-label': 'Type de partie' },
      h(
        'button.seg-btn' + (this.lobbyMode === 'solo' ? '.active' : ''),
        {
          id: 'lob-solo',
          type: 'button',
          onclick: () => {
            if (this.lobbyMode === 'solo') return;
            this.lobbyMode = 'solo';
            if (snap.joined && snap.roomType === 'multi') this.client.leave();
            this.renderLobby();
          },
        },
        'Solo',
      ),
      h(
        'button.seg-btn' + (this.lobbyMode === 'multi' ? '.active' : ''),
        {
          id: 'lob-multi',
          type: 'button',
          onclick: () => {
            if (this.lobbyMode === 'multi') return;
            this.lobbyMode = 'multi';
            if (snap.joined && snap.roomType === 'solo') this.client.leave();
            void this.client.watchMulti();
            this.renderLobby();
          },
        },
        'Multijoueur en direct',
      ),
    );

    const colorGrid = h(
      'div.color-grid',
      {},
      ...PLAYER_COLORS.map((hex) => {
        const taken = takenColors.has(hex);
        const selected = this.playerColor === hex;
        return h('button.swatch' + (selected ? '.selected' : '') + (taken ? '.taken' : ''), {
          type: 'button',
          'data-color': hex,
          title: COLOR_LABELS[hex] ?? hex,
          'aria-label': COLOR_LABELS[hex] ?? hex,
          disabled: taken,
          style: `background:${hex}`,
          onclick: () => {
            if (taken) return;
            this.playerColor = hex;
            saveGamePrefs(this.playerName, this.playerColor);
            if (isJoinedMulti) {
              const trimmed = this.playerName.trim();
              if (trimmed) void this.client.joinMulti(trimmed, this.playerColor);
            } else {
              this.renderLobby();
            }
          },
        });
      }),
    );
    const colorBlock = h('div', {}, h('div.sec-title', {}, 'Votre couleur'), colorGrid);

    const playersList = h('div.player-list');
    let playersHeader = 'Joueur';
    if (this.lobbyMode === 'solo') {
      playersList.append(
        h(
          'div.player-row',
          {},
          h(
            'span.player-id',
            {},
            h('span.dot-sq', { style: `background:${this.playerColor}` }),
            h('span', {}, this.playerName.trim() || 'Joueur'),
          ),
          h('span.host-tag', {}, 'Solo'),
        ),
      );
    } else {
      const players = room?.players ?? [];
      const connectedCount = players.filter((p) => p.connected).length;
      playersHeader =
        room && room.phase !== 'lobby'
          ? `Salon · partie en cours (${connectedCount})`
          : `Salon (${connectedCount} prêt${connectedCount > 1 ? 's' : ''})`;
      if (players.length === 0) {
        playersList.append(
          h('div.player-row', {}, h('span', { style: 'color:var(--c-starMid)' }, 'Aucun joueur connecté pour le moment')),
        );
      } else {
        for (const p of players) {
          const isMe = p.id === snap.playerId;
          playersList.append(
            h(
              'div.player-row',
              {},
              h(
                'span.player-id',
                {},
                h('span.dot-sq', { style: `background:${p.color}` }),
                h('span', {}, `${p.name}${isMe ? ' (vous)' : ''}${p.connected ? '' : ' (déco)'}`),
              ),
              p.isHost
                ? h('span.host-tag', {}, 'Hôte')
                : h('span', { style: 'color:var(--c-grass);font-size:11px' }, p.waitingNextRound ? 'En attente' : 'Prêt'),
            ),
          );
        }
      }
    }
    const playersBlock = h('div', {}, h('div.sec-title', {}, playersHeader), playersList);

    const canEditSettings = this.lobbyMode === 'solo' || (isJoinedMulti && isHost);
    const setMode = (mode: GameMode) => {
      if (!canEditSettings) return;
      if (this.lobbyMode === 'solo') {
        this.soloSettings.mode = mode;
        this.renderLobby();
      } else {
        this.client.updateSettings({ mode });
      }
    };
    const setRounds = (rounds: number) => {
      if (!canEditSettings) return;
      if (this.lobbyMode === 'solo') {
        this.soloSettings.rounds = rounds;
        this.renderLobby();
      } else {
        this.client.updateSettings({ rounds });
      }
    };
    const setSeconds = (roundSeconds: number) => {
      if (!canEditSettings) return;
      if (this.lobbyMode === 'solo') {
        this.soloSettings.roundSeconds = roundSeconds;
        this.renderLobby();
      } else {
        this.client.updateSettings({ roundSeconds });
      }
    };
    const toggleVideos = () => {
      if (!canEditSettings) return;
      if (this.lobbyMode === 'solo') {
        this.soloSettings.includeVideos = !this.soloSettings.includeVideos;
        this.renderLobby();
      } else {
        this.client.updateSettings({ includeVideos: !settings.includeVideos });
      }
    };

    const settingsBlock = h(
      'div.settings-box',
      {},
      h('div.sec-title', {}, 'Paramètres de la partie'),
      h(
        'div.seg-row',
        {},
        h(
          'button.seg-btn' + (settings.mode === 'geo_time' ? '.active' : ''),
          { id: 'set-geo', type: 'button', disabled: !canEditSettings, onclick: () => setMode('geo_time') },
          'Lieu + Année',
        ),
        h(
          'button.seg-btn' + (settings.mode === 'time_only' ? '.active' : ''),
          { id: 'set-time', type: 'button', disabled: !canEditSettings, onclick: () => setMode('time_only') },
          'Année seulement',
        ),
      ),
      h(
        'div.seg-row.three',
        {},
        ...[5, 8, 10].map((r) =>
          h(
            'button.seg-btn' + (settings.rounds === r ? '.active' : ''),
            { type: 'button', 'data-rounds': String(r), disabled: !canEditSettings, onclick: () => setRounds(r) },
            `${r} manches`,
          ),
        ),
      ),
      h(
        'div.seg-row.four',
        { 'aria-label': 'Temps par manche' },
        ...[0, 30, 60, 90].map((s) =>
          h(
            'button.seg-btn' + (settings.roundSeconds === s ? '.active' : ''),
            { type: 'button', 'data-seconds': String(s), disabled: !canEditSettings, onclick: () => setSeconds(s) },
            s === 0 ? 'Sans chrono' : `${s} s`,
          ),
        ),
      ),
      h(
        'div.toggle-line',
        {},
        h('span', {}, 'Inclure vidéos courtes (≤ 2 min)'),
        h(
          'button.px-btn.sm',
          { id: 'set-videos', type: 'button', disabled: !canEditSettings, onclick: toggleVideos },
          settings.includeVideos ? 'Oui' : 'Non',
        ),
      ),
    );

    const actions: HTMLElement[] = [];
    if (this.lobbyMode === 'solo') {
      actions.push(
        h(
          'button.px-btn.primary.block',
          { id: 'btn-start-game', type: 'button', onclick: () => this.handleLobbyPrimaryAction() },
          'Lancer la partie',
        ),
      );
    } else if (!isJoinedMulti) {
      actions.push(
        h(
          'button.px-btn.primary.block',
          { id: 'btn-join-lobby', type: 'button', onclick: () => this.handleLobbyPrimaryAction() },
          room && room.phase !== 'lobby' ? 'Rejoindre la partie en cours' : 'Rejoindre le salon',
        ),
      );
    } else {
      if (isHost) {
        actions.push(
          h(
            'button.px-btn.primary.block',
            { id: 'btn-start-game', type: 'button', onclick: () => this.client.startGame() },
            'Lancer la partie',
          ),
        );
      } else {
        actions.push(
          h(
            'button.px-btn.primary.block',
            { id: 'btn-wait-host', type: 'button', disabled: true },
            "En attente de l'hôte…",
          ),
        );
      }
      actions.push(
        h(
          'button.px-btn.sm.block',
          {
            id: 'btn-leave-lobby',
            type: 'button',
            onclick: () => {
              this.client.leave();
              void this.client.watchMulti();
            },
          },
          'Quitter le salon',
        ),
      );
    }

    this.lobbyTopEl!.replaceChildren(segRow);
    this.lobbyBottomEl!.replaceChildren(colorBlock, playersBlock, settingsBlock, ...actions);
  }

  private handleLobbyPrimaryAction(): void {
    const trimmed = this.playerName.trim();
    if (!trimmed) {
      this.toast.show('Entrez votre prénom');
      this.lobbyNameInput?.focus();
      return;
    }
    if (this.lobbyMode === 'solo') {
      void this.client.startSolo(trimmed, this.playerColor, { ...this.soloSettings });
    } else {
      void this.client.joinMulti(trimmed, this.playerColor);
    }
  }

  // ------------------------------------------------------------------ 3. Guessing

  /** The round's one video element: moved between the photo box and the phone thumbnail. */
  private roundVideo(url: string): HTMLVideoElement {
    const src = videoSrc(url);
    if (this.videoEl?.getAttribute('src') !== src) {
      this.videoEl = h('video', { src, autoplay: true, loop: true, playsinline: true });
      this.videoEl.muted = this.muted;
    }
    return this.videoEl;
  }

  /** Apply the sound setting to the video wherever it now sits, and keep it playing. */
  private syncRoundVideo(): void {
    const video = this.videoEl;
    if (!video?.isConnected) return;
    video.muted = video.closest('.corner-thumb') !== null || this.muted;
    // A refused autoplay is no error: the first frame stays and a tap opens the video.
    void video.play().catch(() => {});
  }

  private ensureGuessMediaBox(rs: RoundStartMessage): HTMLElement {
    if (this.guessMediaBox && this.guessMediaKey === rs.mediaUrl) return this.guessMediaBox;

    this.guessMediaKey = rs.mediaUrl;
    const box = h('div.photo-box', {
      id: 'open-lightbox',
      onclick: (e: Event) => {
        if ((e.target as HTMLElement).closest('#btn-mute-video')) return;
        this.lightbox = { kind: rs.kind, src: rs.mediaUrl, caption: '' };
        this.renderLightbox();
      },
    });
    if (rs.kind === 'video') {
      const label = () => ` Vidéo · ${this.muted ? 'Muet' : 'Son'}`;
      const badge = h(
        'button.video-badge',
        {
          id: 'btn-mute-video',
          type: 'button',
          onclick: (e: Event) => {
            e.stopPropagation();
            this.muted = !this.muted;
            this.syncRoundVideo();
            badge.replaceChildren(icon('play'), label());
            this.toast.show(this.muted ? 'Son coupé' : 'Son activé', undefined, 1600);
          },
        },
        icon('play'),
        label(),
      );
      box.append(badge);
    } else {
      box.append(h('img', { src: rs.mediaUrl, alt: 'Photo à deviner' }));
    }
    box.append(h('span.zoom-photo-hint', {}, 'Agrandir'));
    this.guessMediaBox = box;
    return box;
  }

  private buildYearBox(room: RoomStateMessage, compact: boolean, disabled: boolean): HTMLElement {
    const min = room.yearRange.min;
    const max = room.yearRange.max;
    this.guessYear = clamp(this.guessYear, min, max);
    const span = max - min;
    // a short library gives fewer distinct years than four ticks
    const ticks = [...new Set([min, min + Math.round(span / 3), min + Math.round((2 * span) / 3), max])];

    if (!this.yearSliderEl || Number(this.yearSliderEl.min) !== min || Number(this.yearSliderEl.max) !== max) {
      this.yearSliderEl = h('input.px-range', {
        id: 'yr-slider',
        type: 'range',
        min: String(min),
        max: String(max),
        step: '1',
        value: String(this.guessYear),
        'aria-label': 'Année estimée',
      });
      this.yearSliderEl.addEventListener('input', () => {
        if (this.isLockedIn()) return;
        this.guessYear = Number(this.yearSliderEl!.value);
        if (this.yearValEl) this.yearValEl.textContent = String(this.guessYear);
        this.disarmConfirm();
      });
    }
    this.yearSliderEl.disabled = disabled;
    this.yearSliderEl.value = String(this.guessYear);

    if (!this.yearValEl) {
      this.yearValEl = h('strong.year-val', { id: 'yr-display' }, String(this.guessYear));
    } else {
      this.yearValEl.textContent = String(this.guessYear);
    }

    return h(
      'div.year-box' + (disabled ? '.locked' : ''),
      {},
      h(
        'div.year-top',
        {},
        h('span.sec-title', { style: 'margin:0' }, compact ? 'Année' : 'Année estimée'),
        this.yearValEl,
      ),
      this.yearSliderEl,
      h(
        'div.year-ticks',
        {},
        ...ticks.map((yr) =>
          h(
            'button',
            {
              type: 'button',
              'data-yr': String(yr),
              disabled,
              onclick: () => {
                if (disabled) return;
                this.guessYear = yr;
                this.yearSliderEl!.value = String(yr);
                this.yearValEl!.textContent = String(yr);
                this.disarmConfirm();
              },
            },
            String(yr),
          ),
        ),
      ),
    );
  }

  private renderGuess(): void {
    this.tickTimer();
    const snap = this.client.snap;
    const room = snap.roomState;
    const rs = snap.roundStart;
    if (!room || !rs) return;

    const me = this.getMe();
    const isSpectating = Boolean(me?.waitingNextRound || me?.excluded);
    const locked = this.isLockedIn();
    const isHost = room.hostId === snap.playerId;
    const hasPin = this.guessLat !== null && this.guessLon !== null;
    const modeLabel = rs.mode === 'geo_time' ? 'Lieu + Année' : 'Année seulement';

    const activeConnected = room.players.filter((p) => p.connected && !p.waitingNextRound && !p.excluded);
    const submittedCount = activeConnected.filter((p) => p.submitted).length;
    const waitingPlayers = activeConnected.filter((p) => !p.submitted);
    const canContinueWithout =
      isHost && activeConnected.length >= 2 && waitingPlayers.length === 1 && waitingPlayers[0]!.id !== snap.playerId;
    const continueTarget = canContinueWithout && this.continueTargetId === waitingPlayers[0]!.id
      ? waitingPlayers[0]!
      : null;
    const continueBanner = continueTarget
      ? h(
          'div.continue-bar',
          {},
          h('span', {}, `${continueTarget.name} bloque la manche :`),
          h(
            'div.continue-actions',
            {},
            h(
              'button.px-btn.sm.primary',
              {
                id: 'btn-continue-without',
                type: 'button',
                onclick: () => {
                  this.client.continueWithout(continueTarget.id);
                  this.continueTargetId = null;
                },
              },
              'Continuer sans lui/elle',
            ),
            h(
              'button.px-btn.sm',
              {
                type: 'button',
                onclick: () => {
                  this.continueTargetId = null;
                  this.render();
                },
              },
              'Annuler',
            ),
          ),
        )
      : null;

    const skipCount = activeConnected.filter((p) => p.votedSkip).length;
    const iVotedSkip = Boolean(me?.votedSkip);
    const voteSkipText =
      room.roomType === 'solo'
        ? 'Autre photo'
        : iVotedSkip
          ? `Annuler autre photo (${skipCount}/${activeConnected.length})`
          : skipCount > 0
            ? `Autre photo (${skipCount}/${activeConnected.length})`
            : 'Autre photo';

    const voteSkipLink = !isSpectating
      ? h(
          'button.vote-skip-link' + (iVotedSkip ? '.voted' : ''),
          {
            id: 'btn-vote-skip',
            type: 'button',
            onclick: () => this.client.voteSkip(!iVotedSkip),
          },
          voteSkipText,
        )
      : null;

    const validateLabel = isSpectating
      ? 'Vous jouerez à la manche suivante'
      : locked
        ? room.roomType === 'solo'
          ? 'Validé'
          : `Validé · En attente (${submittedCount}/${activeConnected.length})`
        : this.confirmArmed
          ? 'Confirmer ?'
          : 'Valider';

    const validateBtn = h(
      'button.px-btn.primary.block' + (this.confirmArmed ? '.armed' : ''),
      {
        id: 'btn-validate',
        type: 'button',
        disabled: locked || isSpectating,
        onclick: () => {
          if (locked || isSpectating) return;
          if (rs.mode === 'geo_time' && (this.guessLat === null || this.guessLon === null)) {
            this.toast.show('Touchez la planète pour placer votre épingle');
            return;
          }
          if (!this.confirmArmed) {
            this.armConfirm();
            return;
          }
          clearTimeout(this.confirmTimer);
          this.confirmArmed = false;
          // Locked only once the server says so (player_submitted): a lost frame can be resent.
          const sent = this.client.submitGuess(
            rs.mode === 'geo_time' ? this.guessLat : null,
            rs.mode === 'geo_time' ? this.guessLon : null,
            this.guessYear,
          );
          if (!sent) this.toast.show('Connexion perdue, réessayez', undefined, 3000);
          else if (room.roomType === 'multi') this.toast.show('Réponse confirmée et verrouillée !', undefined, 2000);
          this.render();
        },
      },
      validateLabel,
    );

    const mediaBox = this.ensureGuessMediaBox(rs);
    const video = rs.kind === 'video' ? this.roundVideo(rs.mediaUrl) : null;
    const videoInThumb = this.isPhone && !this.phonePhotoOpen && rs.mode === 'geo_time';
    if (video && !videoInThumb && video.parentElement !== mediaBox) mediaBox.prepend(video);
    const yearBox = this.buildYearBox(room, this.isPhone, locked || isSpectating);

    if (!this.isPhone) {
      const shell = this.root.querySelector<HTMLElement>('aside.side-panel.guess-panel');
      if (!shell || !this.guessDynamicEl || !this.guessHeadSlot || !this.guessMediaSlot) {
        this.guessHeadSlot = h('div.round-head');
        this.guessMediaSlot = h('div.media-slot');
        this.guessDynamicEl = h('div.guess-dynamic');
        this.root.replaceChildren(
          h(
            'aside.side-panel.guess-panel',
            { 'aria-label': 'Panneau de réponse' },
            this.guessHeadSlot,
            this.guessMediaSlot,
            this.guessDynamicEl,
          ),
        );
      }

      this.guessHeadSlot.replaceChildren(
        h('span', {}, `Manche ${rs.round} / ${rs.totalRounds}`),
        this.timerEl,
        h('span.mode-pill', {}, modeLabel),
      );
      if (this.guessMediaSlot.firstElementChild !== mediaBox) {
        this.guessMediaSlot.replaceChildren(mediaBox);
      }

      const hintText = isSpectating
        ? 'Manche en cours · vous jouerez à la prochaine'
        : locked
          ? 'Réponse confirmée et verrouillée (non modifiable)'
          : rs.mode === 'geo_time'
            ? hasPin
              ? 'Épingle placée · touchez la planète pour déplacer'
              : 'Touchez la planète pour placer votre épingle'
            : 'Mode Année seulement · pas de lieu à deviner';

      const lockList = h(
        'div.lock-list',
        {},
        h('div.sec-title', { style: 'margin:0' }, `Joueurs (${submittedCount}/${activeConnected.length})`),
        ...room.players
          .filter((p) => p.connected)
          .map((p) => {
            const canAct = canContinueWithout && p.id === waitingPlayers[0]!.id;
            const statusText = p.waitingNextRound
              ? 'Prochaine'
              : p.excluded
                ? 'Passé'
                : p.submitted
                  ? 'Validé'
                  : p.away
                    ? 'Absent'
                    : 'Réfléchit…';
            const dotEl = canAct
              ? h('button.dot-sq.dot-action', {
                  type: 'button',
                  title: `Continuer sans ${p.name}`,
                  'aria-label': `Continuer sans ${p.name}`,
                  style: `background:${p.color}`,
                  onclick: () => {
                    this.continueTargetId = this.continueTargetId === p.id ? null : p.id;
                    this.render();
                  },
                })
              : h('span.dot-sq', { style: `background:${p.color}` });

            return h(
              'div.lock-row' + (canAct ? '.actionable' : ''),
              {},
              h('span.player-id', {}, dotEl, `${p.name}${p.id === snap.playerId ? ' (vous)' : ''}`),
              h('span.lock-status.' + (p.submitted ? 'ready' : 'wait'), {}, statusText),
            );
          }),
      );

      this.guessDynamicEl!.replaceChildren(
        h('div.pin-hint', {}, hintText),
        yearBox,
        lockList,
        ...(continueBanner ? [continueBanner] : []),
        validateBtn,
        ...(voteSkipLink ? [h('div.vote-skip-wrap', {}, voteSkipLink)] : []),
      );
      return;
    }

    // Phone layout
    const showPhotoModal = this.phonePhotoOpen && rs.mode === 'geo_time';
    if (showPhotoModal) {
      const card = h(
        'div.phone-photo-card',
        {},
        h('div.round-head', {}, h('span', {}, `Manche ${rs.round} / ${rs.totalRounds}`), this.timerEl, h('span.mode-pill', {}, modeLabel)),
        mediaBox,
        h(
          'button.px-btn.primary.block',
          {
            id: 'btn-place-map',
            type: 'button',
            onclick: () => {
              this.phonePhotoOpen = false;
              this.render();
            },
          },
          'Placer sur la carte',
        ),
        voteSkipLink ? h('div.vote-skip-wrap', {}, voteSkipLink) : null,
      );
      this.root.replaceChildren(h('div.phone-photo-overlay', {}, card));
      return;
    }

    let cornerThumb: HTMLElement | null = null;
    if (rs.mode === 'geo_time') {
      const thumbEl = video ?? h('img', { src: rs.mediaUrl, alt: 'Miniature' });
      cornerThumb = h(
        'button.corner-thumb',
        {
          id: 'btn-expand-photo',
          type: 'button',
          'aria-label': rs.kind === 'video' ? 'Agrandir la vidéo' : 'Agrandir la photo',
          onclick: () => {
            this.phonePhotoOpen = true;
            this.render();
          },
        },
        thumbEl,
        h('span', {}, rs.kind === 'video' ? 'Vidéo [+]' : 'Photo [+]'),
      );
    }

    const dockStatus = isSpectating
      ? 'Prochaine manche'
      : locked
        ? 'Réponse verrouillée'
        : `Manche ${rs.round}/${rs.totalRounds}`;

    const dockRight =
      room.roomType === 'multi'
        ? h(
            'div.dock-dots',
            { 'aria-label': `${submittedCount} joueurs sur ${activeConnected.length} prêts` },
            ...activeConnected.map((p) =>
              h('span.dock-dot' + (p.submitted ? '.ready' : ''), {
                title: `${p.name}: ${p.submitted ? 'Validé' : 'En cours'}`,
                style: `background:${p.submitted ? p.color : 'transparent'};border-color:${p.color}`,
              }),
            ),
          )
        : h(
            'span',
            { id: 'dock-pin-hint', style: 'font-size:10px;color:var(--c-starCool)' },
            rs.mode === 'geo_time' ? (hasPin ? 'Épingle placée' : 'Touchez la carte') : 'Année seulement',
          );

    const continueControl =
      continueBanner ??
      (canContinueWithout
        ? h(
            'button.px-btn.sm.block',
            {
              id: 'btn-continue-ask',
              type: 'button',
              onclick: () => {
                this.continueTargetId = waitingPlayers[0]!.id;
                this.render();
              },
            },
            `Continuer sans ${waitingPlayers[0]!.name}`,
          )
        : null);

    const dock = h(
      'div.phone-dock',
      {},
      rs.mode === 'time_only' ? mediaBox : null,
      h('div.dock-top', {}, h('span', { style: 'font-size:11px;color:var(--c-starMid)' }, dockStatus), this.timerEl, dockRight),
      continueControl,
      yearBox,
      h('div.dock-actions', {}, voteSkipLink, h('div', { style: 'flex:1' }, validateBtn)),
    );

    this.root.replaceChildren(cornerThumb ?? '', dock);
  }

  // ------------------------------------------------------------------ 4. Reveal

  private renderReveal(): void {
    const snap = this.client.snap;
    const room = snap.roomState;
    const rev = snap.roundReveal;
    if (!room || !rev) return;

    const me = this.getMe();
    const isSpectating = Boolean(me?.waitingNextRound || me?.excluded);
    const activeConnected = room.players.filter((p) => p.connected && !p.waitingNextRound && !p.excluded);
    const readyCount = activeConnected.filter((p) => p.ready).length;
    const readyTotal = activeConnected.length;
    const myReady = Boolean(me?.ready);

    const sorted = [...rev.results].sort((a, b) => b.roundScore - a.roundScore);
    const dateStr = formatTakenDateFr(rev.answer.takenAt);
    const metaParts = [rev.answer.placeName, dateStr, rev.answer.cameraModel].filter(Boolean);
    const titleStr = rev.answer.eventName || rev.answer.placeName || 'Souvenir';
    if (this.revealThumb?.dataset.url !== rev.mediaUrl) {
      if (rev.kind === 'video') {
        const vid = h('video.event-thumb', { src: videoSrc(rev.mediaUrl), playsinline: true, preload: 'metadata' });
        vid.muted = true;
        this.revealThumb = vid;
      } else {
        this.revealThumb = h('img.event-thumb', { src: rev.mediaUrl, alt: titleStr });
      }
      this.revealThumb.id = 'open-lightbox';
      this.revealThumb.dataset.url = rev.mediaUrl;
      this.revealThumb.addEventListener('click', () => {
        this.lightbox = {
          kind: rev.kind,
          src: rev.mediaUrl,
          caption: [titleStr, rev.answer.placeName, dateStr].filter(Boolean).join(' · '),
        };
        this.renderLightbox();
      });
    }

    const banner = h(
      'div.event-banner',
      {},
      this.revealThumb,
      h('div', {}, h('div.event-name', {}, titleStr), h('div.event-meta', {}, metaParts.join(' · '))),
    );

    const formatResultSub = (r: RoundRevealMessage['results'][number]): string => {
      if (!r.guess) return 'Passé ce tour (0 pt)';
      const diff = r.guess.year - rev.answer.year;
      const yearText =
        diff === 0
          ? `${r.guess.year} (exact)`
          : `${r.guess.year} (${diff > 0 ? '+' : ''}${diff} an${Math.abs(diff) > 1 ? 's' : ''})`;
      return rev.mode === 'geo_time' && r.distanceKm !== null
        ? `${Math.round(r.distanceKm).toLocaleString('fr-FR')} km · ${yearText}`
        : yearText;
    };

    const readyStatusById = new Map(room.players.map((p) => [p.id, p.ready]));
    const awayIds = new Set(room.players.filter((p) => p.away).map((p) => p.id));
    const scoreList = h(
      'div.score-list',
      {},
      ...sorted.map((r, idx) => {
        const isMe = r.playerId === snap.playerId;
        const pReady = readyStatusById.get(r.playerId) ?? false;
        const pill =
          r.guess === null
            ? h('span.ready-pill.wait', {}, 'Passé')
            : h('span.ready-pill.' + (pReady ? 'ready' : 'wait'), {}, pReady ? 'Prêt' : awayIds.has(r.playerId) ? 'Absent' : '…');
        return h(
          'div.score-row' + (idx === 0 ? '.best' : ''),
          {},
          h(
            'div.score-row-top',
            {},
            h(
              'span.player-id',
              {},
              h('span.dot-sq', { style: `background:${r.color}` }),
              `${idx + 1}. ${r.name}${isMe ? ' (vous)' : ''}`,
            ),
            h('span.score-right', {}, pill, h('strong.score-pts', {}, `+${r.roundScore.toLocaleString('fr-FR')}`)),
          ),
          h('div.score-sub', {}, formatResultSub(r)),
        );
      }),
    );

    const readyBtnLabel = isSpectating
      ? 'Vous jouerez à la manche suivante'
      : myReady
        ? room.roomType === 'solo'
          ? 'Prêt ✓'
          : `Prêt ✓ · En attente (${readyCount}/${readyTotal})`
        : 'Prêt';

    const readyBtn = h(
      'button.px-btn.primary.block',
      {
        id: 'btn-reveal-ready',
        type: 'button',
        disabled: myReady || isSpectating,
        onclick: () => {
          if (myReady || isSpectating) return;
          if (!this.client.ready()) this.toast.show('Connexion perdue, réessayez', undefined, 3000);
        },
      },
      readyBtnLabel,
    );

    if (!this.isPhone) {
      this.root.replaceChildren(
        h(
          'aside.side-panel',
          { 'aria-label': 'Révélation de la manche' },
          h('div.round-head', {}, h('span', {}, `Révélation · Manche ${rev.round} / ${rev.totalRounds}`)),
          banner,
          scoreList,
          h(
            'div.ready-footer',
            {},
            h('div.ready-summary', {}, h('span', {}, 'Prêts pour la suite'), h('span', {}, `${readyCount}/${readyTotal}`)),
            readyBtn,
          ),
        ),
      );
      return;
    }

    const myResult = sorted.find((r) => r.playerId === snap.playerId) ?? sorted[0];
    const detailsContent: (HTMLElement | null)[] = [];
    if (this.phoneRevealExpanded || sorted.length <= 1) {
      if (sorted.length > 1) {
        detailsContent.push(
          h(
            'button.px-btn.sm.block',
            {
              id: 'btn-toggle-details',
              type: 'button',
              onclick: () => {
                this.phoneRevealExpanded = false;
                this.render();
              },
            },
            'Réduire ▴',
          ),
        );
      }
      detailsContent.push(scoreList);
    } else if (myResult) {
      detailsContent.push(
        h(
          'div.score-row.best',
          {},
          h(
            'div.score-row-top',
            {},
            h('span.player-id', {}, h('span.dot-sq', { style: `background:${myResult.color}` }), myResult.name),
            h('strong.score-pts', {}, `+${myResult.roundScore.toLocaleString('fr-FR')} pts`),
          ),
          h('div.score-sub', {}, myResult.guess ? `${formatResultSub(myResult)} · cible ${rev.answer.year}` : 'Passé ce tour (0 pt)'),
        ),
        h(
          'button.px-btn.sm.block',
          {
            id: 'btn-toggle-details',
            type: 'button',
            onclick: () => {
              this.phoneRevealExpanded = true;
              this.render();
            },
          },
          `Voir tous les joueurs (${sorted.length}) ▾`,
        ),
      );
    }

    const readyDotsRow =
      readyTotal > 1
        ? h(
            'div.ready-summary',
            {},
            h('span', {}, `Prêts (${readyCount}/${readyTotal})`),
            h(
              'div.dock-dots',
              {},
              ...activeConnected.map((p) =>
                h('span.dock-dot' + (p.ready ? '.ready' : ''), {
                  title: `${p.name}: ${p.ready ? 'Prêt' : 'En attente'}`,
                  style: `background:${p.ready ? p.color : 'transparent'};border-color:${p.color}`,
                }),
              ),
            ),
          )
        : null;

    this.root.replaceChildren(
      h(
        'section.phone-reveal-sheet',
        { 'aria-label': 'Résultats de la manche' },
        banner,
        ...detailsContent,
        readyDotsRow,
        readyBtn,
      ),
    );
  }

  // ------------------------------------------------------------------ 5. Leaderboard

  private renderLeaderboard(): void {
    const snap = this.client.snap;
    const room = snap.roomState;
    const over = snap.gameOver;
    if (!room || !over) return;

    const isHost = room.roomType === 'solo' || room.hostId === snap.playerId;
    const standings = over.standings;
    const first = standings[0];
    const second = standings[1];
    const third = standings[2];

    const podiumEl =
      second && first
        ? third
          ? h(
              'div.podium',
              {},
              h(
                'div.pod-col.pod-2',
                { style: `color:${second.color}` },
                h('span.pod-name', {}, second.name),
                h('span.pod-pts', {}, second.totalScore.toLocaleString('fr-FR')),
                h('div.pod-block', {}, '2'),
              ),
              h(
                'div.pod-col.pod-1',
                { style: `color:${first.color}` },
                h('span.pod-name', {}, `★ ${first.name}`),
                h('span.pod-pts', {}, first.totalScore.toLocaleString('fr-FR')),
                h('div.pod-block', {}, '1'),
              ),
              h(
                'div.pod-col.pod-3',
                { style: `color:${third.color}` },
                h('span.pod-name', {}, third.name),
                h('span.pod-pts', {}, third.totalScore.toLocaleString('fr-FR')),
                h('div.pod-block', {}, '3'),
              ),
            )
          : h(
              'div.podium.two',
              {},
              h(
                'div.pod-col.pod-2',
                { style: `color:${second.color}` },
                h('span.pod-name', {}, second.name),
                h('span.pod-pts', {}, second.totalScore.toLocaleString('fr-FR')),
                h('div.pod-block', {}, '2'),
              ),
              h(
                'div.pod-col.pod-1',
                { style: `color:${first.color}` },
                h('span.pod-name', {}, `★ ${first.name}`),
                h('span.pod-pts', {}, first.totalScore.toLocaleString('fr-FR')),
                h('div.pod-block', {}, '1'),
              ),
            )
        : null;

    const gameList = h(
      'div.score-list',
      {},
      ...standings.map((s, idx) => {
        const parts: string[] = [];
        if (over.mode === 'geo_time' && s.avgDistanceKm !== null) {
          parts.push(`${Math.round(s.avgDistanceKm).toLocaleString('fr-FR')} km moy.`);
        }
        if (s.avgYearDiff !== null) {
          parts.push(`±${s.avgYearDiff.toFixed(1)} an moy.`);
        }
        return h(
          'div.score-row' + (idx === 0 ? '.best' : ''),
          {},
          h(
            'div.score-row-top',
            {},
            h(
              'span.player-id',
              {},
              h('span.dot-sq', { style: `background:${s.color}` }),
              `${s.rank}. ${s.name}${s.playerId === snap.playerId ? ' (vous)' : ''}`,
            ),
            h('strong.score-pts', {}, s.totalScore.toLocaleString('fr-FR')),
          ),
          parts.length > 0 ? h('div.score-sub', {}, parts.join(' · ')) : null,
        );
      }),
    );

    const historyList = h(
      'div.score-list',
      {},
      ...(this.historyScores.length > 0
        ? this.historyScores.map((s, idx) =>
            h(
              'div.record-row',
              {},
              h('span', {}, `${idx + 1}. ${s.playerName}`),
              h(
                'span',
                { style: 'color:var(--c-starMid);font-size:10px' },
                `${s.mode === 'geo_time' ? 'Lieu + Année' : 'Année seulement'} · ${s.rounds} manches`,
              ),
              h('strong.score-pts', {}, s.totalScore.toLocaleString('fr-FR')),
            ),
          )
        : [h('div.record-row', {}, h('span', { style: 'color:var(--c-starMid)' }, 'Aucun record enregistré'))]),
    );

    const replayBtn = h(
      'button.px-btn.primary',
      {
        id: 'btn-replay',
        type: 'button',
        disabled: !isHost,
        onclick: () => this.client.playAgain(),
      },
      isHost ? 'Rejouer' : "En attente de l'hôte…",
    );

    const backBtn = h(
      'button.px-btn',
      {
        id: 'btn-back-planet',
        type: 'button',
        onclick: () => {
          this.client.leave();
          this.setScreen('explorer');
          void this.cb.onEnterExplorer();
        },
      },
      'Retour à la planète',
    );

    this.root.replaceChildren(
      h(
        'div.center-overlay',
        {},
        h(
          'section.px-card.board-card',
          { 'aria-label': 'Classement final' },
          h(
            'div.round-head',
            {},
            h('span', {}, `Fin de partie · ${over.rounds} manche${over.rounds > 1 ? 's' : ''}`),
            h('span.mode-pill', {}, over.mode === 'geo_time' ? 'Lieu + Année' : 'Année seulement'),
          ),
          podiumEl,
          h(
            'div.board-cols',
            {},
            h('div', {}, h('div.sec-title', {}, 'Classement de la partie'), gameList),
            h('div', {}, h('div.sec-title', {}, 'Meilleurs scores (historique)'), historyList),
          ),
          h('div.board-actions', {}, replayBtn, backBtn),
        ),
      ),
    );
  }

  // ------------------------------------------------------------------ Lightbox

  private renderLightbox(): void {
    if (this.lightbox === this.lightboxShown) return;
    this.lightboxShown = this.lightbox;
    if (!this.lightbox) {
      this.lightboxHost.replaceChildren();
      return;
    }
    const lb = this.lightbox;
    const close = () => {
      this.lightbox = null;
      this.renderLightbox();
    };
    const media =
      lb.kind === 'video'
        ? h('video', { src: videoSrc(lb.src), controls: true, autoplay: true, playsinline: true })
        : h('img', { src: lb.src, alt: 'Photo agrandie' });

    const overlay = h(
      'div.lightbox',
      {
        id: 'lightbox',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': lb.kind === 'video' ? 'Vidéo agrandie' : 'Photo agrandie',
        onclick: (e: Event) => {
          if (e.target === overlay) close();
        },
      },
      media,
      lb.caption ? h('div.lb-caption', {}, lb.caption) : null,
      h('button.px-btn.sm', { id: 'close-lightbox', type: 'button', onclick: close }, icon('close'), ' Fermer'),
    );
    this.lightboxHost.replaceChildren(overlay);
    // Called from the opening tap, which is what lets iOS play it with sound.
    if (media instanceof HTMLVideoElement) void media.play().catch(() => {});
  }
}
