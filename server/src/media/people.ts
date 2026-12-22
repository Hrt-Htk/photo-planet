import type { DB } from '../db.js';

/**
 * Items from the same event or the same town as one of `ids`. Home towns (towns of events marked as
 * home) are left out: they come up often enough with the chosen people alone.
 */
export function relatedIds(db: DB, ids: ReadonlySet<string>): string[] {
  const rows = db
    .prepare('SELECT id, event_key, place_city, place_country, is_home FROM media WHERE lat IS NOT NULL')
    .all() as { id: string; event_key: string | null; place_city: string | null; place_country: string | null; is_home: number }[];
  const town = (r: (typeof rows)[number]) => (r.place_city ? `${r.place_city}|${r.place_country}` : null);

  const events = new Set<string>();
  const towns = new Set<string>();
  const homeTowns = new Set<string>();
  for (const r of rows) {
    const t = town(r);
    if (r.is_home && t) homeTowns.add(t);
    if (!ids.has(r.id)) continue;
    if (r.event_key) events.add(r.event_key);
    if (t) towns.add(t);
  }
  return rows
    .filter((r) => {
      const t = town(r);
      if (ids.has(r.id) || r.is_home || (t && homeTowns.has(t))) return false;
      return (r.event_key !== null && events.has(r.event_key)) || (t !== null && towns.has(t));
    })
    .map((r) => r.id);
}
