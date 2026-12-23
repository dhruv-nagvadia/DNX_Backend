import { Router } from 'express';
import { validate } from '@/middlewares/validate';
import { placeSearchLimiter } from '@/middlewares/rateLimit';
import { geoController } from './geo.controller';
import { placeDetailsSchema, reverseGeocodeSchema, searchPlacesSchema } from './geo.validation';

export const geoRoutes = Router();

// Public: no PII, just a geocoding proxy (avoids Nominatim's missing CORS headers). The search and
// place lookups can reach a paid Google service, so they get their own rate limit on top of the
// daily limits set on the Google key.
geoRoutes.get(
  '/reverse',
  placeSearchLimiter,
  validate(reverseGeocodeSchema),
  geoController.reverseGeocode,
);
geoRoutes.get(
  '/search',
  placeSearchLimiter,
  validate(searchPlacesSchema),
  geoController.searchPlaces,
);
geoRoutes.get(
  '/place',
  placeSearchLimiter,
  validate(placeDetailsSchema),
  geoController.placeDetails,
);
