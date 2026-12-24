import { event, toSse, workerInvocationSchema } from '@poof/events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { check } from './check.js';
import { isCredentialVar } from './exec.js';
import { implement } from './implement.js';

/**
 * AgentCore Runtime HTTP contract: port 8080, GET /ping, POST /invocations (SSE response).
 * One run at a time: each AgentCore session gets its own microVM (§8.5).
 */
const PORT = Number(process.env.PORT ?? 8080);
let busy = false;

async function readBody(req: IncomingMessage, limit = 1_000_000): Promise<string> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error('payload too large');
  }
  return body;
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function invocations(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let payload: unknown;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: 'invalid JSON' });
  }
  const parsed = workerInvocationSchema.safeParse(payload);
  if (!parsed.success) return json(res, 400, { error: 'invalid invocation', issues: parsed.error.issues });
  if (busy) return json(res, 409, { error: 'worker busy' });

  busy = true;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
  const inv = parsed.data;
  console.log(JSON.stringify({ msg: 'run started', runId: inv.runId, phase: inv.phase, agent: inv.agent.kind }));
  try {
    for await (const e of inv.phase === 'implement' ? implement(inv) : check(inv)) {
      res.write(toSse(e));
      if (e.type === 'phase_result') console.log(JSON.stringify({ msg: 'run finished', runId: inv.runId, outcome: e.outcome }));
    }
  } catch (e) {
    res.write(toSse(event({ type: 'error', message: (e as Error).message })));
  } finally {
    clearInterval(keepAlive);
    busy = false;
    res.end();
  }
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/ping') return json(res, 200, { status: busy ? 'HealthyBusy' : 'Healthy' });
  if (req.method === 'POST' && req.url === '/invocations') {
    invocations(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    });
    return;
  }
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  // Names only, never values: shows how AgentCore hands credentials to the container, so we know
  // what childEnv() must strip (security review, 2026-12-24).
  const credentialVars = Object.keys(process.env).filter((k) => isCredentialVar(k));
  console.log(JSON.stringify({ msg: 'poof factory worker listening', port: PORT, credentialVars }));
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
