import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module.js';
import { CONFIG, type PoofConfig } from './config/config.js';
import { applyHttpSecurity } from './http-security.js';
import { JsonLogger } from './logging/json-logger.js';
import { requestContext } from './logging/request-context.js';

async function bootstrap() {
  const json = process.env.POOF_LOG_FORMAT === 'json';
  const logger = new JsonLogger({ service: 'api', release: process.env.POOF_COMMIT?.slice(0, 7) });
  // A crash still ends the process; this only makes it a groupable log line first.
  if (json) process.on('uncaughtExceptionMonitor', (err) => logger.error({ err, crashed: true }));
  const app = await NestFactory.create<NestExpressApplication>(AppModule, json ? { logger } : {});
  const config = app.get<PoofConfig>(CONFIG);
  app.use(requestContext);
  applyHttpSecurity(app);
  app.use(cookieParser());
  // The shell (:4000) calls the API (:4001) with the owner's session cookie.
  app.enableCors({ origin: config.shellOrigin, credentials: true });
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
}
await bootstrap();
