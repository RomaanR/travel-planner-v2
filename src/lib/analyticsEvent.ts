import { z } from "zod";

/** Largest /api/events body we read; real events are a few dozen bytes. */
export const MAX_EVENT_BODY_BYTES = 2048;

export const EventSchema = z.object({
  name:  z.string().min(1).max(64).regex(/^[a-z0-9_:. -]+$/i),
  props: z
    .record(z.string().max(64), z.union([z.string().max(200), z.number().finite(), z.boolean()]))
    .refine((props) => Object.keys(props).length <= 10)
    .optional(),
});
