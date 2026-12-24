import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { ProjectsService } from './projects.service.js';

const registerSchema = z.object({
  repoFullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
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
  availableRepos() {
    return this.projects.availableRepos();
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
