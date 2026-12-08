import type { z } from 'zod';
import { badRequest } from './errors.js';

/** Parse with zod and turn the first issue into a 400 validation_error */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const issue = r.error.issues[0];
    const path = issue.path.length ? `${issue.path.join('.')}: ` : '';
    throw badRequest(`${path}${issue.message}`);
  }
  return r.data;
}
