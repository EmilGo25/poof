import { Body, Controller, Get, HttpCode, MessageEvent, Param, ParseUUIDPipe, Post, Query, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { z } from 'zod';
import { RunsService, type StreamItem } from './runs.service.js';

const createSchema = z.object({
  projectSlug: z.string().min(1),
  prompt: z.string().trim().min(3).max(20_000),
  origin: z.enum(['shell', 'chat', 'widget']).default('shell'),
  context: z.record(z.string(), z.unknown()).optional(),
});

@Controller('runs')
export class RunsController {
  constructor(private readonly runs: RunsService) {}

  @Get()
  list(@Query('projectId') projectId?: string) {
    return this.runs.list(projectId);
  }

  @Post()
  create(@Body() body: unknown) {
    return this.runs.create(createSchema.parse(body));
  }

  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.runs.get(id);
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(@Param('id', ParseUUIDPipe) id: string) {
    return this.runs.approve(id);
  }

  @Post(':id/reject')
  @HttpCode(200)
  reject(@Param('id', ParseUUIDPipe) id: string) {
    return this.runs.reject(id);
  }

  /**
   * Server-Sent Events: replays the run's stored events, then streams new ones live.
   * Live events are buffered while history loads so nothing is lost or duplicated.
   */
  @Sse(':id/stream')
  stream(@Param('id', ParseUUIDPipe) id: string): Observable<MessageEvent> {
    return new Observable<MessageEvent>((sub) => {
      const toMessage = (i: StreamItem): MessageEvent => ({ id: String(i.seq), type: i.event.type, data: i.event });
      const buffered: StreamItem[] = [];
      let lastSeq = 0;
      let replayed = false;
      const live = this.runs.live(id).subscribe((i) => {
        if (!replayed) buffered.push(i);
        else if (i.seq > lastSeq) {
          lastSeq = i.seq;
          sub.next(toMessage(i));
        }
      });
      this.runs
        .events(id)
        .then((history) => {
          for (const i of [...history, ...buffered].sort((a, b) => a.seq - b.seq)) {
            if (i.seq <= lastSeq) continue;
            lastSeq = i.seq;
            sub.next(toMessage(i));
          }
          replayed = true;
        })
        .catch((e) => sub.error(e));
      // Heartbeat: proxies (CloudFront, Caddy) close streams that stay silent too long.
      const ping = setInterval(() => sub.next({ type: 'ping', data: '' }), 20_000);
      return () => {
        clearInterval(ping);
        live.unsubscribe();
      };
    });
  }
}
