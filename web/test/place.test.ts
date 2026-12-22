import { describe, expect, it } from 'vitest';
import { placeName } from '../src/ui/place';

const at = (city: string | null, country: string | null) => ({ place: { city, country } });

describe('placeName', () => {
  it('names one town with its country, or just the town on the map', () => {
    const items = [at('Osaka', 'Japon'), at('Osaka', 'Japon')];
    expect(placeName(items)).toBe('Osaka, Japon');
    expect(placeName(items, 'short')).toBe('Osaka');
  });

  it('lists two towns, most photographed first', () => {
    const items = [at('Osaka', 'Japon'), at('Tokyo', 'Japon'), at('Tokyo', 'Japon')];
    expect(placeName(items)).toBe('Tokyo et Osaka, Japon');
    expect(placeName(items, 'short')).toBe('Tokyo et Osaka');
  });

  it('lists three towns in full, and summarises more', () => {
    expect(placeName(['Tokyo', 'Tokyo', 'Osaka', 'Kyoto'].map((c) => at(c, 'Japon')))).toBe('Tokyo, Kyoto et Osaka, Japon');
    const items = ['Tokyo', 'Tokyo', 'Osaka', 'Kyoto', 'Nara'].map((c) => at(c, 'Japon'));
    expect(placeName(items)).toBe('Tokyo, Kyoto et 2 autres, Japon');
  });

  it('falls back to countries', () => {
    expect(placeName([at(null, 'Algérie')])).toBe('Algérie');
    expect(placeName([at('Lisbon', 'Portugal'), at('Vigo', 'Espagne')])).toBe('Espagne et Portugal');
    expect(placeName([at('A', 'Portugal'), at('B', 'Espagne'), at('C', 'France')])).toBe('3 pays');
  });

  it('is empty when nothing is known', () => {
    expect(placeName([{ place: null }, at(null, null)])).toBe('');
  });
});
