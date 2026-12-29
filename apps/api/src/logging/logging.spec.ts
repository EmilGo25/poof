import { InternalServerErrorException, Logger } from '@nestjs/common';
import { GitHubError } from '../github/github.service.js';
import { errorFields, fingerprint } from './error-fields.js';
import { JsonLogger } from './json-logger.js';

describe('fingerprint', () => {
  it('groups messages that differ only in ids, numbers, hashes and quoted values', () => {
    expect(fingerprint('Run 12 failed')).toBe(fingerprint('Run 13 failed'));
    expect(fingerprint('run 1b4e28ba-2fa1-11d2-883f-0016d3cca427 is gone')).toBe('run * is gone');
    expect(fingerprint('commit 4c54016 not found in "form-filler"')).toBe('commit * not found in *');
  });

  it('leaves apostrophes and plain words alone, and uses the first line', () => {
    expect(fingerprint("\nqa didn't answer: it can't connect\nmore")).toBe("qa didn't answer: it can't connect");
    expect(fingerprint('feedback defaced')).toBe('feedback defaced');
  });
});

describe('errorFields', () => {
  it('names an error by its class and code', () => {
    expect(errorFields(new GitHubError('nope', 404)).errorType).toBe('GitHubError:404');
    expect(errorFields(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })).errorType).toBe('Error:ECONNREFUSED');
    expect(errorFields(new InternalServerErrorException('x')).errorType).toBe('InternalServerErrorException');
    expect(errorFields('just text')).toMatchObject({ errorType: 'NonError', message: 'just text' });
  });
});

describe('JsonLogger', () => {
  const lines: string[] = [];
  const logger = new JsonLogger({ service: 'api', release: 'abc1234' }, (l) => lines.push(l));
  const last = () => JSON.parse(lines.at(-1)!) as Record<string, unknown>;

  it('writes one line per entry, with the fields at the top level', () => {
    logger.error({ err: new Error('Run 12 failed\nsecond line'), runId: 'r1', project: 'app' }, undefined, 'Runs');
    expect(lines.at(-1)).not.toContain('\n');
    expect(last()).toMatchObject({
      level: 'error', service: 'api', release: 'abc1234', context: 'Runs',
      errorType: 'Error', fingerprint: 'Run * failed', runId: 'r1', project: 'app',
    });
    expect(last().stack).toContain('logging.spec');
  });

  it('keeps lines below the size at which Docker splits them', () => {
    const err = new Error('é'.repeat(50_000));
    logger.error({ err });
    expect(Buffer.byteLength(lines.at(-1)!)).toBeLessThan(16_384 + 1);
  });

  it("understands Nest's own Logger calls", () => {
    Logger.overrideLogger(logger);
    new Logger('Ctx').log('started');
    expect(last()).toMatchObject({ level: 'info', message: 'started', context: 'Ctx' });
    new Logger('Ctx').error('boom 7', 'the stack');
    expect(last()).toMatchObject({ level: 'error', context: 'Ctx', stack: 'the stack', errorType: 'LoggedError', fingerprint: 'boom *' });
    Logger.overrideLogger(false);
  });
});
