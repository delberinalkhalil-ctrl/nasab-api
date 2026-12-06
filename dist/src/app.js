import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import { config } from './config.js';
import { AppError, fromPg } from './errors.js';
import { realVerifier } from './auth/providers.js';
import authRoutes from './routes/auth.js';
import treeRoutes from './routes/trees.js';
import memberRoutes from './routes/members.js';
import personRoutes from './routes/persons.js';
import changeRoutes from './routes/changes.js';
import mediaRoutes from './routes/media.js';
import cloudRoutes from './routes/cloud.js';
export const userId = (req) => req.user.sub;
export async function buildApp(opts = {}) {
    const app = Fastify({
        logger: opts.logger ?? config.isProd,
        bodyLimit: 1_048_576,
        // On shared hosting the API lives at https://nasabapp.app/api behind Apache/Passenger.
        trustProxy: true,
        rewriteUrl: (req) => {
            const u = req.url ?? '/';
            return u === '/api' ? '/' : u.startsWith('/api/') ? u.slice(4) : u;
        },
    });
    await app.register(helmet);
    await app.register(cors, { origin: config.corsOrigins.length ? config.corsOrigins : false });
    await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
    await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: config.accessTokenTtl } });
    app.decorate('verifier', opts.verifier ?? realVerifier);
    app.decorate('authenticate', async (req) => {
        try {
            await req.jwtVerify();
        }
        catch {
            throw new AppError(401, 'unauthorized');
        }
    });
    app.setErrorHandler((err, req, reply) => {
        let e = err instanceof AppError ? err : null;
        if (!e && err instanceof ZodError)
            e = new AppError(400, 'invalid_input', 'invalid input', err.flatten());
        if (!e)
            e = fromPg(err);
        if (!e && err.statusCode && err.statusCode < 500)
            e = new AppError(err.statusCode, err.code ?? 'bad_request', err.message);
        if (!e) {
            req.log.error(err);
            e = new AppError(500, 'internal_error');
        }
        reply.status(e.status).send({ error: e.code, message: e.message, details: e.details });
    });
    app.get('/health', async () => ({ ok: true, name: 'nasab' }));
    await app.register(authRoutes, { prefix: '/v1/auth' });
    await app.register(treeRoutes, { prefix: '/v1' });
    await app.register(memberRoutes, { prefix: '/v1' });
    await app.register(personRoutes, { prefix: '/v1' });
    await app.register(changeRoutes, { prefix: '/v1' });
    await app.register(mediaRoutes, { prefix: '/v1' });
    await app.register(cloudRoutes, { prefix: '/v1' });
    return app;
}
