import { Request, Response } from 'express';
import { asyncHandler } from '@/utils/asyncHandler';
import { sendSuccess } from '@/utils/ApiResponse';
import { geoService } from './geo.service';
import { PlaceDetailsQuery, ReverseGeocodeQuery, SearchPlacesQuery } from './geo.types';
import { ApiError } from '@/utils/ApiError';

const reverseGeocode = asyncHandler(async (req: Request, res: Response) => {
  const { lat, lng } = req.query as unknown as ReverseGeocodeQuery;
  // `?precise=1` (provider map only) asks for street-level Google data; see geoService.
  const result = await geoService.reverseGeocode(lat, lng, req.query.precise === '1');
  sendSuccess(res, result);
});

const searchPlaces = asyncHandler(async (req: Request, res: Response) => {
  const { q, lat, lng, session } = req.query as unknown as SearchPlacesQuery;
  const near = lat != null && lng != null ? { lat, lng } : undefined;
  sendSuccess(res, await geoService.searchPlaces(q, near, session));
});

const placeDetails = asyncHandler(async (req: Request, res: Response) => {
  const { placeId, session } = req.query as unknown as PlaceDetailsQuery;
  const place = await geoService.placeDetails(placeId, session);
  if (!place) throw ApiError.notFound('Could not load that place. Please search again.');
  sendSuccess(res, place);
});

export const geoController = { reverseGeocode, searchPlaces, placeDetails };
