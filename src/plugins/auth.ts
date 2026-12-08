/**
 * JWT auth for the three audiences. Tokens carry { sub, role, name }.
 * Routes opt in with `preHandler: app.auth('admin' | 'rider' | 'customer')`; the caller is then on
 * `request.actor`.
 */
import fp from 'fastify-plugin';
import jwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Actor } from '../context.js';
import { AppError } from '../lib/errors.js';

export type Role = 'admin' | 'rider' | 'customer';
export interface TokenPayload {
  sub: string;
  role: Role;
  name: string;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: TokenPayload;
    user: TokenPayload;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    auth: (role: Role) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    signToken: (p: TokenPayload) => string;
  }
  interface FastifyRequest {
    actor: Actor;
  }
}

export default fp<{ secret: string; expiresIn: string }>(async (app, opts) => {
  await app.register(jwt, { secret: opts.secret, sign: { expiresIn: opts.expiresIn } });
  app.decorateRequest('actor', null as unknown as Actor);
  app.decorate('signToken', (p: TokenPayload) => app.jwt.sign(p));
  app.decorate('auth', (role: Role) => async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw new AppError(401, 'unauthorized', 'Sign in required');
    }
    if (req.user.role !== role) throw new AppError(403, 'forbidden', `This endpoint is for ${role}s`);
    req.actor = { type: role, id: req.user.sub, name: req.user.name };
  });
});
