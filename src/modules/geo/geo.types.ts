export interface ReverseGeocodeQuery {
  lat: number;
  lng: number;
}

export interface SearchPlacesQuery {
  q: string;
  lat?: number;
  lng?: number;
  /** Google billing session: one id per search, reused for the final place lookup. */
  session?: string;
}

export interface PlaceDetailsQuery {
  placeId: string;
  session?: string;
}

/** One match for a place the provider searched for — enough to pin it and fill the address fields. */
export interface PlaceResult extends ReverseGeocodeResult {
  /** Short title for the suggestion list, e.g. "Sky Mall, Bodakdev". */
  label: string;
  latitude: number;
  longitude: number;
}

/**
 * One row in the search list. Google suggestions carry a `placeId` only — the coordinates and
 * address parts are fetched with `GET /geo/place` once the provider picks one (that is what ends
 * the billing session). OpenStreetMap results arrive complete, with coordinates already filled in.
 */
export interface PlaceSuggestion {
  label: string;
  /** Second line under the label, e.g. "Bodakdev, Ahmedabad, Gujarat". */
  detail?: string | null;
  placeId?: string;
  latitude?: number;
  longitude?: number;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
}

export interface ReverseGeocodeResult {
  address: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
}
