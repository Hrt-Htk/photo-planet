import { api, type MediaItem, type Merge } from './api';

type Listener = (items: MediaItem[]) => void;

/** The media list, refreshed from the server; polls while anything is processing. */
class Store {
  items: MediaItem[] = [];
  loaded = false;
  private listeners = new Set<Listener>();
  private seenMerges = new Set<number>();
  private latestMerges: Merge[] = [];
  /** Items uploaded from this page: only their duplicate merges are reported here. */
  private mine = new Set<string>();
  /** Called with duplicates the server removed among this page's uploads. */
  onMerges: ((merges: Merge[]) => void) | null = null;
  private pollTimer: number | undefined;
  private inflight: Promise<void> | null = null;

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    if (this.loaded) fn(this.items);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn(this.items);
    clearTimeout(this.pollTimer);
    if (this.items.some((i) => i.status === 'processing')) {
      this.pollTimer = window.setTimeout(() => void this.refresh(), 2000);
    }
  }

  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const { items, merges = [] } = await api.list();
        this.items = items;
        this.loaded = true;
        this.emit();
        this.latestMerges = merges;
        this.reportMerges();
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** Note an upload from this page (its merge may already have been listed by a poll). */
  uploadedHere(id: string): void {
    this.mine.add(id);
    this.reportMerges();
  }

  private reportMerges() {
    const fresh = this.latestMerges.filter((m) => this.mine.has(m.uploadId) && !this.seenMerges.has(m.id));
    for (const m of fresh) this.seenMerges.add(m.id);
    if (fresh.length) this.onMerges?.(fresh);
  }

  /** Insert or replace items locally (e.g. right after an upload or edit). */
  upsert(...items: MediaItem[]): void {
    const byId = new Map(this.items.map((i) => [i.id, i]));
    for (const item of items) byId.set(item.id, item);
    this.items = [...byId.values()];
    this.emit();
  }

  remove(...ids: string[]): void {
    const gone = new Set(ids);
    this.items = this.items.filter((i) => !gone.has(i.id));
    this.emit();
  }

  get(id: string): MediaItem | undefined {
    return this.items.find((i) => i.id === id);
  }

  get placed(): (MediaItem & { lat: number; lon: number })[] {
    return this.items.filter((i): i is MediaItem & { lat: number; lon: number } => i.lat !== null && i.lon !== null);
  }

  get unplaced(): MediaItem[] {
    return this.items.filter((i) => i.lat === null || i.lon === null);
  }
}

export const store = new Store();
