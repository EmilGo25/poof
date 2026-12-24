import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module.js';
import { CONFIG, type PoofConfig } from './config/config.js';
import { applyHttpSecurity } from './http-security.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get<PoofConfig>(CONFIG);
  applyHttpSecurity(app);
  app.use(cookieParser());
  // The shell (:4000) calls the API (:4001) with the owner's session cookie.
  app.enableCors({ origin: config.shellOrigin, credentials: true });
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
}
await bootstrap();
