import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { BedrockController } from './bedrock/bedrock.controller.js';
import { BedrockService } from './bedrock/bedrock.service.js';
import { AuthController } from './auth/auth.controller.js';
import { OwnerGuard } from './auth/owner.guard.js';
import { SessionService } from './auth/session.service.js';
import { ConfigModule } from './config/config.module.js';
import { ErrorsFilter } from './errors.filter.js';
import { GitHubAppStore } from './github/github-app.store.js';
import { GitHubService } from './github/github.service.js';
import { SetupController } from './github/setup.controller.js';
import { HealthController } from './health/health.controller.js';
import { IncidentsController } from './incidents/incidents.controller.js';
import { IncidentsService } from './incidents/incidents.service.js';
import { CloudWatchProjectLogs, PROJECT_LOGS } from './incidents/log-source.js';
import { RunsController } from './runs/runs.controller.js';
import { RunsService } from './runs/runs.service.js';
import { workerClientProvider } from './runs/worker.client.js';
import { ConnectionsController } from './agents/connections.controller.js';
import { ConnectionsService } from './agents/connections.service.js';
import { AwsSecretStore, SECRET_STORE } from './agents/secret-store.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { AwsProjectsCloud, PROJECTS_CLOUD } from './publish/cloud.js';
import { PublishController } from './publish/publish.controller.js';
import { PublishService } from './publish/publish.service.js';
import { ProjectsController } from './projects/projects.controller.js';
import { ProjectsService } from './projects/projects.service.js';

@Module({
  imports: [ConfigModule, PrismaModule],
  controllers: [HealthController, SetupController, AuthController, ProjectsController, BedrockController, RunsController, ConnectionsController, PublishController, IncidentsController],
  providers: [
    GitHubAppStore,
    GitHubService,
    SessionService,
    ProjectsService,
    BedrockService,
    RunsService,
    ConnectionsService,
    PublishService,
    IncidentsService,
    { provide: PROJECT_LOGS, useClass: CloudWatchProjectLogs },
    { provide: PROJECTS_CLOUD, useClass: AwsProjectsCloud },
    { provide: SECRET_STORE, useClass: AwsSecretStore },
    workerClientProvider,
    { provide: APP_GUARD, useClass: OwnerGuard },
    { provide: APP_FILTER, useClass: ErrorsFilter },
  ],
})
export class AppModule {}
