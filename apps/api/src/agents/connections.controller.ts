import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { agentKindsView } from './agent-kinds.js';
import { ConnectionsService } from './connections.service.js';

const label = z.string().trim().min(1).max(80);
const credential = z.string().min(1).max(1000);
/** Claude Code permission-rule syntax, e.g. `Bash(psql:*)`, `Write(./migrations/**)` or a tool name. */
const toolRule = z
  .string()
  .trim()
  .regex(/^[A-Za-z][\w-]*(\(.{1,180}\))?$/, 'Use a tool name or a rule like Bash(psql:*)');

@Controller()
export class ConnectionsController {
  constructor(private readonly connections: ConnectionsService) {}

  @Get('agents')
  kinds() {
    return agentKindsView();
  }

  @Get('connections')
  list() {
    return this.connections.list();
  }

  @Post('connections')
  create(@Body() body: unknown) {
    const input = z
      .object({ agent: z.string(), authKind: z.string(), label, credential, makeDefault: z.boolean().optional() })
      .parse(body);
    return this.connections.create(input);
  }

  @Put('connections/:id/credential')
  replace(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.connections.replaceCredential(id, z.object({ credential }).parse(body).credential);
  }

  @Patch('connections/:id')
  rename(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.connections.rename(id, z.object({ label }).parse(body).label);
  }

  @Post('connections/:id/default')
  @HttpCode(200)
  makeDefault(@Param('id', ParseUUIDPipe) id: string) {
    return this.connections.makeDefault(id);
  }

  @Post('connections/:id/test')
  @HttpCode(200)
  test(@Param('id', ParseUUIDPipe) id: string) {
    return this.connections.test(id);
  }

  @Delete('connections/:id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.connections.remove(id);
  }

  @Get('projects/:slug/agent-policy')
  policy(@Param('slug') slug: string) {
    return this.connections.getPolicy(slug);
  }

  @Put('projects/:slug/agent-policy')
  setPolicy(@Param('slug') slug: string, @Body() body: unknown) {
    const policy = z
      .object({
        agentConnectionId: z.string().uuid().nullable(),
        maxBudgetUsd: z.number().positive().max(1000).nullable(),
        maxTurns: z.number().int().positive().max(500).nullable(),
        disallowedTools: z.array(toolRule).max(50),
      })
      .parse(body);
    return this.connections.setPolicy(slug, policy);
  }
}
