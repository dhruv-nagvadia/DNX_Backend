import { randomUUID } from 'crypto';
import { env } from '@/config';

import { PlaceResult, PlaceSuggestion, ReverseGeocodeResult } from './geo.types';

/**
 * Google Maps Platform lookups for the provider's "pin your business" map: Places API (New) for the
 * search box and Geocoding API for turning a pinned spot into an address.
 *
 * Cost control, all deliberate:
 *  - Autocomplete and the final place lookup share one billing `session`, which Google prices as a
 *    single session instead of per keystroke.
 *  - The place lookup asks only for location + address fields (Google's cheapest "Essentials" tier).
 *  - Nothing from Google is cached here (its terms don't allow storing results); only the place id.
 *  - Every function throws on any failure, so the caller falls back to the free OpenStreetMap data.
 *  - Daily request limits on the key itself (set in Google Cloud) are the hard stop on spending.
 */

export const googleEnabled = (): boolean => !!env.GOOGLE_MAPS_SERVER_KEY;

const SEARCH_RADIUS_M = 50_000; // Places' maximum bias radius
const TIMEOUT_MS = 6000;

interface Component {
  longText?: string;
  long_name?: string;
  types?: string[];
}

const nameOf = (c: Component) => c.longText ?? c.long_name ?? '';

/** Pulls the address pieces we fill the form with out of Google's address components. */
function partsFrom(components: Component[]): ReverseGeocodeResult {
  const get = (...types: string[]): string | null => {
    for (const t of types) {
      const hit = components.find((c) => c.types?.includes(t) && nameOf(c));
      if (hit) return nameOf(hit);
    }
    return null;
  };

  const premise = get('premise', 'subpremise');
  const street = [get('street_number'), get('route')].filter(Boolean).join(' ') || null;
  const locality = get('sublocality_level_1', 'sublocality', 'neighborhood');
  const city = get('locality', 'administrative_area_level_3', 'administrative_area_level_2');
  const address = [...new Set([premise, street, locality].filter((x): x is string => !!x))].join(
    ', ',
  );

  return {
    address: address || null,
    city,
    state: get('administrative_area_level_1'),
    postalCode: get('postal_code'),
  };
}

interface AutocompleteResponse {
  suggestions?: {
    placePrediction?: {
      placeId?: string;
      text?: { text?: string };
      structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
    };
  }[];
}

/** Search-as-you-type suggestions near `bias`. Places only — coordinates come from `placeDetails`. */
export async function autocomplete(
  query: string,
  bias: { lat: number; lng: number },
  session?: string,
): Promise<PlaceSuggestion[]> {
  const res = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': env.GOOGLE_MAPS_SERVER_KEY as string,
    },
    body: JSON.stringify({
      input: query,
      includedRegionCodes: ['in'],
      languageCode: 'en',
      sessionToken: session ?? randomUUID(),
      locationBias: {
        circle: { center: { latitude: bias.lat, longitude: bias.lng }, radius: SEARCH_RADIUS_M },
      },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Places autocomplete HTTP ${res.status}`);

  const out: PlaceSuggestion[] = [];
  for (const s of ((await res.json()) as AutocompleteResponse).suggestions ?? []) {
    const p = s.placePrediction;
    if (!p?.placeId) continue;
    const main = p.structuredFormat?.mainText?.text ?? p.text?.text;
    if (!main) continue;
    out.push({
      label: main,
      detail: p.structuredFormat?.secondaryText?.text ?? null,
      placeId: p.placeId,
    });
  }
  return out.slice(0, 8);
}

interface PlaceDetailsResponse {
  location?: { latitude?: number; longitude?: number };
  formattedAddress?: string;
  addressComponents?: Component[];
}

/** Coordinates + address of a picked suggestion. Sending the same `session` closes the session. */
export async function placeDetails(placeId: string, session?: string): Promise<PlaceResult | null> {
  const params = new URLSearchParams({ languageCode: 'en' });
  if (session) params.set('sessionToken', session);
  const res = await fetch(
    `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?${params.toString()}`,
    {
      headers: {
        'X-Goog-Api-Key': env.GOOGLE_MAPS_SERVER_KEY as string,
        // Only Essentials-tier fields: location and address. (Name would bump it to a pricier tier.)
        'X-Goog-FieldMask': 'location,formattedAddress,addressComponents',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!res.ok) throw new Error(`Places details HTTP ${res.status}`);

  const data = (await res.json()) as PlaceDetailsResponse;
  const { latitude, longitude } = data.location ?? {};
  if (latitude == null || longitude == null) return null;

  const parts = partsFrom(data.addressComponents ?? []);
  return {
    label: data.formattedAddress ?? parts.address ?? 'Selected place',
    latitude,
    longitude,
    ...parts,
    // The formatted address is the best fallback when Google gave no street-level pieces.
    address: parts.address ?? data.formattedAddress ?? null,
  };
}

interface GeocodeResponse {
  status?: string;
  results?: { address_components?: Component[] }[];
}

/** Address of a pinned spot. Merges the first few results so a missing PIN/city is filled from a wider one. */
export async function reverse(lat: number, lng: number): Promise<ReverseGeocodeResult> {
  const params = new URLSearchParams({
    latlng: `${lat},${lng}`,
    language: 'en',
    key: env.GOOGLE_MAPS_SERVER_KEY as string,
  });
  const res = await fetch(
    `https://maps.googleapis.com/maps/api/geocode/json?${params.toString()}`,
    {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  // Never put the request URL in an error: it carries the API key.
  if (!res.ok) throw new Error(`Geocoding HTTP ${res.status}`);

  const data = (await res.json()) as GeocodeResponse;
  if (data.status && data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
    throw new Error(`Geocoding status ${data.status}`);
  }
  const components = (data.results ?? []).slice(0, 5).flatMap((r) => r.address_components ?? []);
  if (components.length === 0) throw new Error('Geocoding found nothing');
  return partsFrom(components);
}
