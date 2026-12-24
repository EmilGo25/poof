import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth/auth.controller.js';
import { OwnerGuard } from './auth/owner.guard.js';
import { SessionService } from './auth/session.service.js';
import { ConfigModule } from './config/config.module.js';
import { ErrorsFilter } from './errors.filter.js';
import { GitHubAppStore } from './github/github-app.store.js';
import { GitHubService } from './github/github.service.js';
import { SetupController } from './github/setup.controller.js';
import { HealthController } from './health/health.controller.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ProjectsController } from './projects/projects.controller.js';
import { ProjectsService } from './projects/projects.service.js';

@Module({
  imports: [ConfigModule, PrismaModule],
  controllers: [HealthController, SetupController, AuthController, ProjectsController],
  providers: [
    GitHubAppStore,
    GitHubService,
    SessionService,
    ProjectsService,
    { provide: APP_GUARD, useClass: OwnerGuard },
    { provide: APP_FILTER, useClass: ErrorsFilter },
  ],
})
export class AppModule {}
