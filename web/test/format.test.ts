import { describe, expect, it } from 'vitest';
import type { MediaItem } from '../src/api';
import { byUploadNewest, formatUploadDay, plural, uploadDayKey } from '../src/format';

const item = (uploadedAt: string, name = 'x') => ({ uploadedAt, name }) as MediaItem;

describe('plural', () => {
  it('uses singular for 0 and 1 in French', () => {
    expect(plural(0, 'photo')).toBe('0 photo');
    expect(plural(1, 'photo')).toBe('1 photo');
    expect(plural(2, 'photo')).toBe('2 photos');
  });
});

describe('upload days (feed)', () => {
  it('uses the local calendar day of the upload', () => {
    const d = new Date(2026, 10, 5, 23, 30); // 5 Nov 2026, 23:30 local
    expect(uploadDayKey(item(d.toISOString()))).toBe('2026-11-05');
    expect(uploadDayKey(item('not a date'))).toBe('');
  });

  it("says Aujourd'hui and Hier, then dates", () => {
    const now = new Date(2026, 10, 6, 9, 0);
    expect(formatUploadDay('2026-11-06', now)).toBe("Aujourd'hui");
    expect(formatUploadDay('2026-11-05', now)).toBe('Hier');
    expect(formatUploadDay('2026-11-04', now)).toBe('4 nov. 2026');
    expect(formatUploadDay('', now)).toBe('Il y a quelque temps');
  });

  it('works across month and year boundaries', () => {
    expect(formatUploadDay('2025-12-31', new Date(2026, 0, 1, 8))).toBe('Hier');
  });

  it('sorts newest upload first', () => {
    const list = [item('2026-11-01T10:00:00Z', 'a'), item('2026-11-05T10:00:00Z', 'b'), item('2026-11-03T10:00:00Z', 'c')];
    expect(list.sort(byUploadNewest).map((i) => i.name)).toEqual(['b', 'c', 'a']);
  });
});
