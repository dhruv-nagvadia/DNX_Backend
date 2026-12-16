import path from 'path';
import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { env, isDev } from '@/config';
import { apiRouter } from '@/routes';
import { notFound } from '@/middlewares/notFound';
import { errorHandler } from '@/middlewares/errorHandler';
import { UPLOAD_DIR } from '@/middlewares/upload';
import { apiLimiter } from '@/middlewares/rateLimit';
import { paymentMode } from '@/lib/razorpay';
import { serveUploadedImage } from '@/lib/imageStore';
import { asyncHandler } from '@/utils/asyncHandler';

export function createApp(): Application {
  const app = express();

  // Behind a hosting proxy / tunnel (Render, ngrok, nginx, ...) the real client IP arrives in
  // X-Forwarded-For. Trust the first proxy so the rate limiter counts each visitor separately
  // instead of treating everyone as one IP.
  app.set('trust proxy', 1);

  // Security & parsing
  app.use(
    helmet({
      // Allow the web/mobile clients to load uploaded images from a different origin.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      credentials: true,
    }),
  );
  app.use(
    express.json({
      limit: '1mb',
      // Keep the raw body so the Razorpay webhook signature can be verified.
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  if (isDev) app.use(morgan('dev'));

  // Serve uploaded business images.
  app.use('/uploads', express.static(UPLOAD_DIR));
  // …and the ones stored in the database (everything uploaded from now on).
  app.get(
    '/uploads/:id',
    asyncHandler(async (req, res) => serveUploadedImage(req, res)),
  );
  // Serve curated static assets (e.g. category/product-type browse images) —
  // distinct from /uploads, which is for user-submitted provider/product photos.
  app.use('/assets', express.static(path.resolve(process.cwd(), 'public')));

  // Health check (used by load balancers / uptime monitors)
  // `version` is the commit Render built (RENDER_GIT_COMMIT), so a deploy can be verified from outside.
  app.get('/health', (_req, res) =>
    res.json({
      success: true,
      message: 'ok',
      payments: paymentMode(),
      version: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
    }),
  );

  // All versioned API routes
  app.use('/api/v1', apiLimiter, apiRouter);

  // 404 + centralized error handling (must be last)
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
