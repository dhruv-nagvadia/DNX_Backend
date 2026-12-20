export interface ReverseGeocodeQuery {
  lat: number;
  lng: number;
}

export interface SearchPlacesQuery {
  q: string;
  lat?: number;
  lng?: number;
}

/** One match for a place the provider searched for — enough to pin it and fill the address fields. */
export interface PlaceResult extends ReverseGeocodeResult {
  /** Short title for the suggestion list, e.g. "Sky Mall, Bodakdev". */
  label: string;
  latitude: number;
  longitude: number;
}

export interface ReverseGeocodeResult {
  address: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
}
