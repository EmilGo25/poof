import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { z } from 'zod';
import { PublishService } from './publish.service.js';

/** Without `env` the value is shared by QA and prod; `qa` sets a value only QA uses (D41). */
const secretSchema = z.object({
  value: z.string().min(1).max(8192),
  env: z.literal('qa').optional(),
});
const rollbackSchema = z.object({
  env: z.enum(['qa', 'prod']),
  releaseId: z.uuid(),
});
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Publish (D37 §4.6): one page per project, driven by these routes. */
@Controller()
export class PublishController {
  constructor(private readonly publish: PublishService) {}

  @Get('projects/:slug/publish')
  overview(@Param('slug') slug: string) {
    return this.publish.overview(slug);
  }

  @Post('projects/:slug/publish')
  start(@Param('slug') slug: string) {
    return this.publish.start(slug);
  }

  @Post('projects/:slug/rollback')
  rollback(@Param('slug') slug: string, @Body() body: unknown) {
    const { env, releaseId } = rollbackSchema.parse(body);
    return this.publish.rollback(slug, env, releaseId);
  }

  /** Takes the app down and deletes its AWS resources. Body: { confirm: "<slug>" }. */
  @Post('projects/:slug/unpublish')
  unpublish(@Param('slug') slug: string, @Body() body: unknown) {
    const confirm = (body as { confirm?: unknown } | null)?.confirm;
    return this.publish.unpublish(slug, confirm);
  }

  /** Write-only: the value is never returned or stored by Poof. */
  @Put('projects/:slug/secrets/:name')
  @HttpCode(200)
  setSecret(
    @Param('slug') slug: string,
    @Param('name') name: string,
    @Body() body: unknown,
  ) {
    if (!SECRET_NAME.test(name))
      throw new BadRequestException('Invalid secret name');
    const { value, env } = secretSchema.parse(body);
    return this.publish.setSecret(slug, name, value, env);
  }

  @Post('publish-runs/:id/approve')
  @HttpCode(200)
  approve(@Param('id', ParseUUIDPipe) id: string) {
    return this.publish.approve(id);
  }

  @Post('publish-runs/:id/reject')
  @HttpCode(200)
  reject(@Param('id', ParseUUIDPipe) id: string) {
    return this.publish.reject(id);
  }

  @Post('publish-runs/:id/retry')
  @HttpCode(200)
  retry(@Param('id', ParseUUIDPipe) id: string) {
    return this.publish.retry(id);
  }
}
