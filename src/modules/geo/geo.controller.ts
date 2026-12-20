import { Request, Response } from 'express';
import { asyncHandler } from '@/utils/asyncHandler';
import { sendSuccess } from '@/utils/ApiResponse';
import { geoService } from './geo.service';
import { ReverseGeocodeQuery, SearchPlacesQuery } from './geo.types';

const reverseGeocode = asyncHandler(async (req: Request, res: Response) => {
  const { lat, lng } = req.query as unknown as ReverseGeocodeQuery;
  const result = await geoService.reverseGeocode(lat, lng);
  sendSuccess(res, result);
});

const searchPlaces = asyncHandler(async (req: Request, res: Response) => {
  const { q, lat, lng } = req.query as unknown as SearchPlacesQuery;
  const near = lat != null && lng != null ? { lat, lng } : undefined;
  sendSuccess(res, await geoService.searchPlaces(q, near));
});

export const geoController = { reverseGeocode, searchPlaces };
