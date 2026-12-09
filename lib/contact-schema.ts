import { z } from 'zod';

/** Validation contract shared by the contact create and import routes. */
export const contactSchema = z.object({
  email: z.string().email(),
  name: z.string().max(200).optional(),
  phone: z.string().max(50).optional(),
  notes: z.string().max(1000).optional(),
  groups: z.array(z.string()).optional(),
});
