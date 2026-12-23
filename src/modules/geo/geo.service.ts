import { logger } from '@/utils/logger';

import * as google from './geo.google';
import { PlaceResult, PlaceSuggestion, ReverseGeocodeResult } from './geo.types';

interface NominatimAddress {
  road?: string;
  house_number?: string;
  suburb?: string;
  neighbourhood?: string;
  city?: string;
  town?: string;
  village?: string;
  county?: string;
  state_district?: string;
  state?: string;
  postcode?: string;
}

interface NominatimResponse {
  address?: NominatimAddress;
}

// Nominatim's usage policy requires every client to identify itself.
const USER_AGENT = 'DNX-Provider-App/1.0';

/**
 * Reverse-geocodes device coordinates via OpenStreetMap's Nominatim — free,
 * keyless, and (unlike BigDataCloud) reliably returns a real postal code for
 * Indian addresses. Called server-side because Nominatim doesn't send CORS
 * headers, so the browser can't call it directly.
 */
async function reverseGeocode(
  lat: number,
  lng: number,
  precise = false,
): Promise<ReverseGeocodeResult> {
  // `precise` is the provider's "pin your business" map: street-level Google data. Everyone else
  // (the customer app's location label) stays on the free service, so it can't use up the quota.
  if (precise && google.googleEnabled()) {
    try {
      return await google.reverse(lat, lng);
    } catch (e) {
      logger.warn(`[geo] google reverse failed, using OpenStreetMap: ${String(e)}`);
    }
  }
  const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&addressdetails=1&zoom=17`;
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' },
  });
  if (!res.ok) {
    return { address: null, city: null, state: null, postalCode: null };
  }

  const data = (await res.json()) as NominatimResponse;
  const addr = data.address ?? {};

  const locality = addr.suburb ?? addr.neighbourhood ?? null;
  const city = addr.city ?? addr.town ?? addr.village ?? addr.state_district ?? addr.county ?? null;
  const state = addr.state ?? null;
  const postalCode = addr.postcode ?? null;
  const address = [locality, city].filter(Boolean).join(', ') || null;

  return { address, city, state, postalCode };
}

interface NominatimSearchResult {
  lat?: string;
  lon?: string;
}

/**
 * Best-effort forward-geocode: an approximate lat/lng for a postal code (or
 * city/state as a fallback) — used to fill in coordinates for an address the
 * customer typed manually (no GPS), so the travel fee can still be
 * estimated. Accuracy is postal-code-area level, not house-level.
 */
async function forwardGeocode(input: {
  postalCode?: string;
  city?: string;
  state?: string;
}): Promise<{ latitude: number; longitude: number } | null> {
  const params = new URLSearchParams({ format: 'json', limit: '1', country: 'India' });
  if (input.postalCode) {
    params.set('postalcode', input.postalCode);
  } else if (input.city || input.state) {
    params.set('q', [input.city, input.state].filter(Boolean).join(', '));
  } else {
    return null;
  }

  try {
    const url = `https://nominatim.openstreetmap.org/search?${params.toString()}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      logger.warn(`[geo] forward geocode failed: HTTP ${res.status} for ${params.toString()}`);
      return null;
    }

    const results = (await res.json()) as NominatimSearchResult[];
    const best = results[0];
    if (!best?.lat || !best?.lon) {
      logger.warn(`[geo] forward geocode found nothing for ${params.toString()}`);
      return null;
    }

    const latitude = Number(best.lat);
    const longitude = Number(best.lon);
    if (Number.isNaN(latitude) || Number.isNaN(longitude)) return null;

    return { latitude, longitude };
  } catch (e) {
    logger.warn(`[geo] forward geocode error for ${params.toString()}: ${String(e)}`);
    return null;
  }
}

interface NominatimPlace {
  lat?: string;
  lon?: string;
  name?: string;
  display_name?: string;
  address?: NominatimAddress;
}

// Search results are cached for a while: typing re-asks the same few queries, and
// Nominatim's policy is about one request per second for the whole server.
const SEARCH_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 300;
const searchCache = new Map<string, { at: number; items: PlaceResult[] }>();

/**
 * Where the provider is looking, so nearby places rank first (e.g. Gujarat for a Gujarat user).
 * Used when the app doesn't send one — Ahmedabad, the platform's default city.
 */
const DEFAULT_BIAS = { lat: 23.0225, lng: 72.5714 };
const INDIA_BBOX = '68.1,6.5,97.4,35.7'; // minLon,minLat,maxLon,maxLat

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    housenumber?: string;
    street?: string;
    district?: string;
    locality?: string;
    city?: string;
    county?: string;
    state?: string;
    postcode?: string;
    countrycode?: string;
  };
}

/** Administrative areas (taluka, tehsil…) are not what people call their town — keep them out of labels and the city. */
const isAdminArea = (name?: string | null) =>
  !!name && /taluka|tehsil|tahsil|mandal|\b(block|district)\b/i.test(name);

/** Type-ahead search (Photon, OpenStreetMap data) — built for as-you-type use and can favour a location. */
async function searchPhoton(
  query: string,
  bias: { lat: number; lng: number },
): Promise<PlaceResult[]> {
  const params = new URLSearchParams({
    q: query,
    limit: '10',
    lang: 'en',
    lat: String(bias.lat),
    lon: String(bias.lng),
    location_bias_scale: '0.5',
    bbox: INDIA_BBOX,
  });
  const res = await fetch(`https://photon.komoot.io/api/?${params.toString()}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const items: PlaceResult[] = [];
  for (const f of ((await res.json()) as { features?: PhotonFeature[] }).features ?? []) {
    const p = f.properties ?? {};
    const [longitude, latitude] = f.geometry?.coordinates ?? [];
    if (p.countrycode !== 'IN' || latitude == null || longitude == null) continue;

    const locality = [p.district, p.locality].find((x) => x && !isAdminArea(x)) ?? null;
    const city = [p.city, p.county].find((x) => x && !isAdminArea(x)) ?? null;
    const street = [p.housenumber, p.street].filter(Boolean).join(' ') || null;
    const address = [street, locality].filter(Boolean).join(', ') || null;
    const label = [
      ...new Set([p.name, locality, city].filter((x): x is string => !!x && x !== p.state)),
    ]
      .slice(0, 3)
      .join(', ');
    if (!label) continue;

    items.push({
      label,
      latitude,
      longitude,
      address,
      city,
      state: p.state ?? null,
      postalCode: p.postcode ?? null,
    });
  }
  return items;
}

/** Fallback search (Nominatim) for when Photon is down or finds nothing. */
async function searchNominatim(query: string): Promise<PlaceResult[]> {
  const params = new URLSearchParams({
    q: query,
    format: 'json',
    addressdetails: '1',
    limit: '6',
    countrycodes: 'in',
  });
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const items: PlaceResult[] = [];
  for (const p of (await res.json()) as NominatimPlace[]) {
    const latitude = Number(p.lat);
    const longitude = Number(p.lon);
    if (!p.lat || !p.lon || Number.isNaN(latitude) || Number.isNaN(longitude)) continue;

    const addr = p.address ?? {};
    const locality = addr.suburb ?? addr.neighbourhood ?? null;
    const city =
      addr.city ?? addr.town ?? addr.village ?? addr.state_district ?? addr.county ?? null;
    const street = [addr.house_number, addr.road].filter(Boolean).join(' ') || null;
    const address = [street, locality].filter(Boolean).join(', ') || null;
    const label =
      [...new Set([p.name, locality ?? city].filter(Boolean))].join(', ') ||
      (p.display_name ?? '').split(',').slice(0, 2).join(',').trim();

    items.push({
      label: label || 'Selected place',
      latitude,
      longitude,
      address,
      city,
      state: addr.state ?? null,
      postalCode: addr.postcode ?? null,
    });
  }
  return items;
}

/**
 * Looks a place up by name/address/landmark (India only) for the "pin your business" map.
 * Each result carries coordinates plus the address parts, so picking one can fill the whole form.
 * `near` ranks places close to the provider first; without it the default city is used.
 */
async function searchOpenStreetMap(
  query: string,
  near?: { lat: number; lng: number },
): Promise<PlaceResult[]> {
  const q = query.trim();
  const bias = near ?? DEFAULT_BIAS;
  // ~10 km grid: the same area shares cached answers, a different region doesn't.
  const key = `${q.toLowerCase()}|${bias.lat.toFixed(1)}|${bias.lng.toFixed(1)}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit.items;

  let items: PlaceResult[] = [];
  try {
    items = await searchPhoton(q, bias);
  } catch (e) {
    logger.warn(`[geo] photon search failed for "${q}": ${String(e)}`);
  }
  if (items.length === 0) {
    try {
      items = await searchNominatim(q);
    } catch (e) {
      logger.warn(`[geo] nominatim search failed for "${q}": ${String(e)}`);
      return []; // Don't cache a failure — the next try may work.
    }
  }

  // The same name can come back several times (e.g. one road in segments); show it once.
  const seen = new Set<string>();
  items = items
    .filter((i) => {
      const k = `${i.label.toLowerCase()}|${i.state ?? ''}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 8);

  if (searchCache.size >= SEARCH_CACHE_MAX)
    searchCache.delete(searchCache.keys().next().value as string);
  searchCache.set(key, { at: Date.now(), items });
  return items;
}

/**
 * The "pin your business" search box. Uses Google when a key is set (far better coverage of small
 * Indian areas) and the free OpenStreetMap search otherwise, or if Google fails or is over its
 * daily limit. Google rows carry a `placeId`; resolve the picked one with `placeDetails`.
 */
async function searchPlaces(
  query: string,
  near?: { lat: number; lng: number },
  session?: string,
): Promise<PlaceSuggestion[]> {
  if (google.googleEnabled()) {
    try {
      const found = await google.autocomplete(query.trim(), near ?? DEFAULT_BIAS, session);
      if (found.length > 0) return found; // not cached: Google's terms don't allow storing results
    } catch (e) {
      logger.warn(`[geo] google search failed, using OpenStreetMap: ${String(e)}`);
    }
  }
  return searchOpenStreetMap(query, near);
}

/** Coordinates and address for a Google suggestion the provider picked (ends the billing session). */
async function placeDetails(placeId: string, session?: string): Promise<PlaceResult | null> {
  if (!google.googleEnabled()) return null;
  try {
    return await google.placeDetails(placeId, session);
  } catch (e) {
    logger.warn(`[geo] google place lookup failed: ${String(e)}`);
    return null;
  }
}

export const geoService = { reverseGeocode, forwardGeocode, searchPlaces, placeDetails };
