import type { FastifyRequest } from 'fastify';

export type Query = Record<string, string | undefined>;
export const q = (req: FastifyRequest) => (req.query ?? {}) as Query;
export const p = (req: FastifyRequest) => req.params as Record<string, string>;
