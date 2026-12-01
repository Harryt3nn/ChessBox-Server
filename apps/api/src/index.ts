/* apps/api/src/index.ts */

import { env } from './env';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { fastifyTRPCPlugin } from '@trpc/server/adapters/fastify';
import { appRouter } from './routers/appRouter';
import { createContext, prisma } from './trpc';

const fastify = Fastify({
  logger: true,
  // Only trust X-Forwarded-For when a reverse proxy is in front (Caddy in compose);
  // otherwise clients could spoof their IP and dodge rate limits.
  trustProxy: env.trustProxy,
});

await fastify.register(cors, { origin: env.corsOrigin });

// Coarse per-IP request limit. Auth procedures have a stricter per-call limit in trpc.ts.
await fastify.register(rateLimit, {
  max: 300,
  timeWindow: '1 minute',
  allowList: (req) => req.url === '/health',
});

fastify.get('/health', async (_req, reply) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { status: 'ok' };
  } catch (err) {
    fastify.log.error(err, 'health check: database unreachable');
    return reply.code(503).send({ status: 'error' });
  }
});

await fastify.register(fastifyTRPCPlugin, {
  prefix: '/trpc',
  trpcOptions: {
    router: appRouter,
    createContext,
    maxBatchSize: 10,
  },
});

async function shutdown(signal: string) {
  fastify.log.info(`${signal} received, shutting down`);
  try {
    await fastify.close();
    await prisma.$disconnect();
    process.exit(0);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

try {
  await fastify.listen({ port: env.port, host: '0.0.0.0' });
} catch (err) {
  fastify.log.error(err);
  process.exit(1);
}
