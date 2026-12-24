import { z } from 'zod';

// Redis GEO cannot index latitudes beyond this (the Web Mercator limit).
export const lat = z.number().min(-85.05).max(85.05);
export const lng = z.number().min(-180).max(180);
export const point = z.object({ lat, lng });

export const errorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(z.unknown()),
    request_id: z.string(),
  }),
});

export const errorResponses = (...codes: number[]): Record<number, typeof errorBody> =>
  Object.fromEntries([...codes, 429].map((c) => [c, errorBody]));

/** Marks a route in the docs as needing a bearer token. */
export const bearer = [{ bearer: [] }];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);
