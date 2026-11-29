import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { json } from 'express';
import { AppModule } from './app.module';
import { APP_CONFIG, AppConfig } from './config/config';

export function configureApp(app: INestApplication) {
  const config = app.get<AppConfig>(APP_CONFIG);
  app.setGlobalPrefix('api/v1', { exclude: ['health/(.*)'] });
  app.enableCors({
    origin: config.CORS_ORIGINS.split(',').map((o) => o.trim()),
    credentials: false,
  });
  app.enableShutdownHooks();
  const express = (app as NestExpressApplication).getHttpAdapter().getInstance();
  express.disable('x-powered-by');
  express.set('trust proxy', 1); // behind Azure Front Door / App Service
  // Import batches from the data-migration extractor can hold thousands of
  // records; every other route keeps the default 100 kB body limit.
  // (Wrapped so Nest still registers its own global JSON parser: it skips
  // that when it finds a middleware named "jsonParser" already mounted.)
  const largeJson = json({ limit: '25mb' });
  express.use('/api/v1/migration/batches', function migrationBatchJson(req, res, next) {
    largeJson(req, res, next);
  });
  return app;
}

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: false });
  return configureApp(app);
}
