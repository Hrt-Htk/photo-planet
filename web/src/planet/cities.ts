export interface City {
  name: string;
  lat: number;
  lon: number;
  tier: 1 | 2 | 3;
  prio: number;
}

/** Public reference cities shown progressively by zoom tier without overlapping. */
export const CITIES: readonly City[] = [
  // Tier 1: world capitals & major global hubs
  { name: 'Paris', lat: 48.86, lon: 2.35, tier: 1, prio: 100 },
  { name: 'Londres', lat: 51.51, lon: -0.13, tier: 1, prio: 95 },
  { name: 'New York', lat: 40.71, lon: -74.01, tier: 1, prio: 94 },
  { name: 'Tokyo', lat: 35.68, lon: 139.69, tier: 1, prio: 93 },
  { name: 'Madrid', lat: 40.42, lon: -3.7, tier: 1, prio: 88 },
  { name: 'Rome', lat: 41.9, lon: 12.5, tier: 1, prio: 87 },
  { name: 'Berlin', lat: 52.52, lon: 13.4, tier: 1, prio: 85 },
  { name: 'Le Caire', lat: 30.04, lon: 31.24, tier: 1, prio: 84 },
  { name: 'Rio', lat: -22.91, lon: -43.17, tier: 1, prio: 83 },
  { name: 'Dakar', lat: 14.72, lon: -17.47, tier: 1, prio: 82 },
  { name: 'Moscou', lat: 55.75, lon: 37.62, tier: 1, prio: 80 },
  { name: 'Reykjavik', lat: 64.15, lon: -21.94, tier: 1, prio: 78 },
  { name: 'Nairobi', lat: -1.29, lon: 36.82, tier: 1, prio: 76 },
  { name: 'Pékin', lat: 39.9, lon: 116.4, tier: 1, prio: 86 },
  { name: 'Sydney', lat: -33.87, lon: 151.21, tier: 1, prio: 85 },
  { name: 'Montréal', lat: 45.5, lon: -73.57, tier: 1, prio: 81 },
  { name: 'Mexico', lat: 19.43, lon: -99.13, tier: 1, prio: 80 },
  { name: 'Buenos Aires', lat: -34.6, lon: -58.38, tier: 1, prio: 79 },
  { name: 'Le Cap', lat: -33.92, lon: 18.42, tier: 1, prio: 78 },
  { name: 'Bangkok', lat: 13.76, lon: 100.5, tier: 1, prio: 77 },
  { name: 'Mumbai', lat: 19.08, lon: 72.88, tier: 1, prio: 76 },
  { name: 'Séoul', lat: 37.57, lon: 126.98, tier: 1, prio: 75 },

  // Tier 2: European & continental hubs
  { name: 'Lyon', lat: 45.76, lon: 4.83, tier: 2, prio: 96 },
  { name: 'Marseille', lat: 43.3, lon: 5.37, tier: 2, prio: 91 },
  { name: 'Barcelone', lat: 41.39, lon: 2.17, tier: 2, prio: 87 },
  { name: 'Milan', lat: 45.46, lon: 9.19, tier: 2, prio: 83 },
  { name: 'Lisbonne', lat: 38.72, lon: -9.14, tier: 2, prio: 81 },
  { name: 'Amsterdam', lat: 52.37, lon: 4.9, tier: 2, prio: 79 },
  { name: 'Alger', lat: 36.75, lon: 3.06, tier: 2, prio: 77 },
  { name: 'Stockholm', lat: 59.33, lon: 18.07, tier: 2, prio: 75 },
  { name: 'Athènes', lat: 37.98, lon: 23.73, tier: 2, prio: 74 },
  { name: 'Munich', lat: 48.14, lon: 11.58, tier: 2, prio: 72 },
  { name: 'Dublin', lat: 53.35, lon: -6.26, tier: 2, prio: 71 },
  { name: 'Vienne', lat: 48.21, lon: 16.37, tier: 2, prio: 70 },
  { name: 'Istanbul', lat: 41.01, lon: 28.98, tier: 2, prio: 76 },
  { name: 'Prague', lat: 50.08, lon: 14.44, tier: 2, prio: 69 },
  { name: 'Varsovie', lat: 52.23, lon: 21.01, tier: 2, prio: 68 },
  { name: 'Toronto', lat: 43.65, lon: -79.38, tier: 2, prio: 74 },
  { name: 'Los Angeles', lat: 34.05, lon: -118.24, tier: 2, prio: 76 },
  { name: 'Osaka', lat: 34.69, lon: 135.5, tier: 2, prio: 74 },
  { name: 'Singapour', lat: 1.35, lon: 103.82, tier: 2, prio: 75 },

  // Tier 3: national & regional cities
  { name: 'Bordeaux', lat: 44.84, lon: -0.58, tier: 3, prio: 92 },
  { name: 'Nantes', lat: 47.22, lon: -1.55, tier: 3, prio: 90 },
  { name: 'Toulouse', lat: 43.6, lon: 1.44, tier: 3, prio: 88 },
  { name: 'Strasbourg', lat: 48.57, lon: 7.75, tier: 3, prio: 86 },
  { name: 'Rennes', lat: 48.11, lon: -1.68, tier: 3, prio: 84 },
  { name: 'Lille', lat: 50.63, lon: 3.06, tier: 3, prio: 80 },
  { name: 'Nice', lat: 43.71, lon: 7.26, tier: 3, prio: 79 },
  { name: 'Genève', lat: 46.2, lon: 6.14, tier: 3, prio: 77 },
  { name: 'Bruxelles', lat: 50.85, lon: 4.35, tier: 3, prio: 76 },
  { name: 'Zurich', lat: 47.37, lon: 8.54, tier: 3, prio: 74 },
  { name: 'Montpellier', lat: 43.61, lon: 3.88, tier: 3, prio: 73 },
  { name: 'Clermont-Fd', lat: 45.78, lon: 3.08, tier: 3, prio: 70 },
  { name: 'Grenoble', lat: 45.19, lon: 5.72, tier: 3, prio: 69 },
  { name: 'Dijon', lat: 47.32, lon: 5.04, tier: 3, prio: 67 },
  { name: 'Porto', lat: 41.16, lon: -8.63, tier: 3, prio: 66 },
  { name: 'Édimbourg', lat: 55.95, lon: -3.19, tier: 3, prio: 65 },
];
