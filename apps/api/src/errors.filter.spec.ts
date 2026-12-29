import { BadGatewayException, Controller, Get, Logger, NotFoundException, Param } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ErrorsFilter } from './errors.filter.js';
import { GitHubError } from './github/github.service.js';
import { JsonLogger } from './logging/json-logger.js';
import { requestContext } from './logging/request-context.js';

@Controller()
class FailingController {
  @Get('projects/:slug/:kind')
  fail(@Param('kind') kind: string) {
    if (kind === 'http') throw new BadGatewayException('upstream 1');
    if (kind === 'github') throw new GitHubError('GitHub said no', 403);
    if (kind === 'missing') throw new NotFoundException();
    throw new TypeError('bug');
  }
  @Get('runs/:id')
  run() {
    throw new Error('bug');
  }
}

describe('ErrorsFilter logging', () => {
  let app: NestExpressApplication;
  const lines: Record<string, unknown>[] = [];

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [FailingController],
      providers: [{ provide: APP_FILTER, useClass: ErrorsFilter }],
    }).compile();
    app = mod.createNestApplication<NestExpressApplication>();
    app.use(requestContext);
    await app.init();
    Logger.overrideLogger(new JsonLogger({}, (l) => lines.push(JSON.parse(l) as Record<string, unknown>)));
  });
  beforeEach(() => void lines.splice(0));
  afterAll(async () => {
    Logger.overrideLogger(false);
    await app.close();
  });
  const get = (path: string) => request(app.getHttpServer()).get(path);

  it.each([
    ['http', 502, 'BadGatewayException'],
    ['github', 502, 'GitHubError:403'],
    ['other', 500, 'TypeError'],
  ])('logs a %s failure once, with route, project and the request id it returned', async (kind, status, errorType) => {
    const res = await get(`/projects/app/${kind}?code=secret`).expect(status);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'error', status, errorType, method: 'GET', route: '/projects/:slug/:kind', project: 'app' });
    expect(lines[0].requestId).toBe(res.headers['x-request-id']);
    expect(JSON.stringify(lines[0])).not.toContain('code=secret');
  });

  it('names the run, and stays quiet about 4xx', async () => {
    await get('/runs/r1').expect(500);
    expect(lines[0]).toMatchObject({ runId: 'r1', route: '/runs/:id' });
    lines.splice(0);
    await get('/projects/app/missing').expect(404);
    await get('/nowhere').expect(404);
    expect(lines).toHaveLength(0);
  });
});
