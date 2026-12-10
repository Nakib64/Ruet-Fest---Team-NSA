import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import express, { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { DomainHttpException } from './common/errors/domain.exception';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { RequestIdInterceptor } from './common/interceptors/request-id.interceptor';
import { sanitizeErrorDetails } from './common/utils/redact.util';
import type { AppConfig } from './config/configuration';

interface RateBucket {
  timestamps: number[];
}

export function configureApp(app: INestApplication): void {
  const configService = app.get(ConfigService<AppConfig, true>);
  const security = configService.get('security', { infer: true });

  const expressInstance = app.getHttpAdapter().getInstance() as express.Express;
  expressInstance.disable('x-powered-by');

  // Security headers
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    next();
  });

  // Strict JSON parsing preserving empty-body and SyntaxError -> 400 MALFORMED_JSON, >1mb -> 413 PAYLOAD_TOO_LARGE
  const jsonParser = express.json({
    limit: '1mb',
    strict: false,
    type: () => true,
    verify: (_req, _res, buf) => {
      if (buf.length === 0 || buf.toString('utf8').trim().length === 0) {
        throw new DomainHttpException(400, 'MALFORMED_JSON');
      }
    },
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }

    const contentType = req.headers['content-type'];
    if (
      typeof contentType === 'string' &&
      (contentType.includes('application/xml') ||
        contentType.includes('text/xml') ||
        contentType.includes('multipart/form-data'))
    ) {
      res.status(415).json({ error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }

    jsonParser(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof DomainHttpException) {
        res.status(err.getStatus()).json({ error: err.code });
        return;
      }
      const typedErr = err as { type?: string; status?: number };
      if (typedErr.type === 'entity.too.large' || typedErr.status === 413) {
        res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
        return;
      }
      if (err instanceof SyntaxError || typedErr.type === 'entity.parse.failed' || typedErr.status === 400) {
        res.status(400).json({ error: 'MALFORMED_JSON' });
        return;
      }
      next(err);
    });
  });

  // Opt-in API key auth (excluding /health)
  if (security.apiAuthEnabled) {
    const validKeys = new Set(security.apiKeys);
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path === '/health') {
        next();
        return;
      }
      const headerKey = req.headers['x-api-key'];
      const authHeader = req.headers.authorization;
      const bearerKey =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : '';
      const candidate = typeof headerKey === 'string' ? headerKey.trim() : bearerKey;
      if (!candidate || !validKeys.has(candidate)) {
        res.status(401).json({ error: 'UNAUTHORIZED' });
        return;
      }
      next();
    });
  }

  // Opt-in sliding window rate limiting (excluding /health)
  if (security.rateLimitEnabled) {
    const buckets = new Map<string, RateBucket>();
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path === '/health') {
        next();
        return;
      }
      const now = Date.now();
      const windowStart = now - security.rateLimitWindowMs;
      const key = req.ip ?? 'global';
      const bucket = buckets.get(key) ?? { timestamps: [] };
      bucket.timestamps = bucket.timestamps.filter((t) => t > windowStart);

      if (bucket.timestamps.length >= security.rateLimitMaxRequests) {
        const oldest = bucket.timestamps[0] ?? now;
        const retryAfterSec = Math.max(
          1,
          Math.ceil((oldest + security.rateLimitWindowMs - now) / 1000),
        );
        res.setHeader('Retry-After', String(retryAfterSec));
        res.setHeader('X-RateLimit-Limit', String(security.rateLimitMaxRequests));
        res.setHeader('X-RateLimit-Remaining', '0');
        res.status(429).json({ error: 'RATE_LIMIT_EXCEEDED' });
        return;
      }

      bucket.timestamps.push(now);
      buckets.set(key, bucket);
      res.setHeader('X-RateLimit-Limit', String(security.rateLimitMaxRequests));
      res.setHeader(
        'X-RateLimit-Remaining',
        String(Math.max(0, security.rateLimitMaxRequests - bucket.timestamps.length)),
      );
      next();
    });
  }

  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new RequestIdInterceptor());
  app.enableShutdownHooks();
}

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  configureApp(app);

  const configService = app.get(ConfigService<AppConfig, true>);
  const port = configService.get('port', { infer: true });

  await app.listen(port);
  logger.log(`Night Watch service listening on port ${port}`);
}

if (require.main === module) {
  bootstrap().catch((err: unknown) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    // eslint-disable-next-line no-console
    console.error('Fatal startup error:', sanitizeErrorDetails(msg));
    process.exit(1);
  });
}
