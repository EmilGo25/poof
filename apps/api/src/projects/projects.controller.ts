import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { AuthedRequest } from '../auth/owner.guard.js';
import { z } from 'zod';
import { ProjectsService } from './projects.service.js';

const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

const registerSchema = z.object({
  repoFullName: repoName,
  name: z.string().min(1).max(60).optional(),
  icon: z.string().max(8).optional(),
});

@Controller('projects')
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  list() {
    return this.projects.list();
  }

  @Get('available-repos')
  availableRepos(@Req() req: AuthedRequest) {
    if (!req.owner) throw new ForbiddenException();
    return this.projects.availableRepos(req.owner.githubLogin);
  }

  @Get('repo-access')
  repoAccess(@Query('repo') repo: unknown) {
    return this.projects.repoAccess(repoName.parse(repo));
  }

  @Post()
  register(@Body() body: unknown) {
    return this.projects.register(registerSchema.parse(body));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string) {
    return this.projects.remove(id);
  }
}
