import { z } from 'zod';

export const searchPlacesSchema = z.object({
  query: z.object({
    q: z.string().trim().min(3, 'Type at least 3 letters').max(120),
    // Where the provider is looking — nearby places rank first. Both or neither.
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
  }),
});

export const reverseGeocodeSchema = z.object({
  query: z.object({
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
  }),
});
