import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { IncidentsService } from './incidents.service.js';

const statusSchema = z.object({ status: z.enum(['open', 'resolved', 'ignored']) });

/** The Fixes page (D40 §4.7). */
@Controller('incidents')
export class IncidentsController {
  constructor(private readonly incidents: IncidentsService) {}

  @Get()
  overview() {
    return this.incidents.overview();
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.incidents.get(id);
  }

  @Post(':id/fix')
  @HttpCode(200)
  fix(@Param('id', ParseUUIDPipe) id: string) {
    return this.incidents.fix(id);
  }

  @Post(':id/status')
  @HttpCode(200)
  setStatus(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.incidents.setStatus(id, statusSchema.parse(body).status);
  }
}
