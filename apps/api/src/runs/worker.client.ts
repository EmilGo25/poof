import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';

import type { WorkerInvocation } from '@poof/events';
import { CONFIG, type PoofConfig } from '../config/config.js';

/** Streams the worker's SSE response as text chunks. */
export interface WorkerClient {
  invoke(inv: WorkerInvocation, signal?: AbortSignal): AsyncIterable<string>;
}

async function* decode(stream: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) yield decoder.decode(chunk, { stream: true });
}

/** Local development: the same container image, run with docker on WORKER_URL. */
export class LocalWorkerClient implements WorkerClient {
  constructor(private readonly url: string) {}

  async *invoke(inv: WorkerInvocation, signal?: AbortSignal): AsyncIterable<string> {
    const res = await fetch(`${this.url}/invocations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(inv),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`worker responded ${res.status}: ${await res.text()}`);
    yield* decode(res.body as unknown as AsyncIterable<Uint8Array>);
  }
}

/**
 * AgentCore Runtime (§4.2): outbound-only from the laptop (D2′). One runtime session per
 * run, so each run phase gets its own microVM.
 */
export class AgentCoreWorkerClient implements WorkerClient {
  private readonly client: BedrockAgentCoreClient;

  constructor(
    region: string,
    private readonly runtimeArn: string,
    private readonly qualifier: string,
  ) {
    this.client = new BedrockAgentCoreClient({ region });
  }

  async *invoke(inv: WorkerInvocation, signal?: AbortSignal): AsyncIterable<string> {
    const res = await this.client.send(
      new InvokeAgentRuntimeCommand({
        agentRuntimeArn: this.runtimeArn,
        qualifier: this.qualifier,
        runtimeSessionId: `poof-run-${inv.runId}`, // ≥ 33 chars, one session per run
        contentType: 'application/json',
        accept: 'text/event-stream',
        payload: new TextEncoder().encode(JSON.stringify(inv)),
      }),
      { abortSignal: signal },
    );
    if (!res.response) throw new Error('AgentCore returned no response stream');
    yield* decode(res.response as AsyncIterable<Uint8Array>);
  }
}

export const WORKER_CLIENT = Symbol('WORKER_CLIENT');

export const workerClientProvider = {
  provide: WORKER_CLIENT,
  inject: [CONFIG],
  useFactory: (config: PoofConfig): WorkerClient => {
    if (config.workerMode === 'agentcore') {
      if (!config.factoryRuntimeArn) throw new Error('WORKER_MODE=agentcore needs FACTORY_RUNTIME_ARN');
      return new AgentCoreWorkerClient(config.awsRegion, config.factoryRuntimeArn, config.factoryRuntimeQualifier);
    }
    return new LocalWorkerClient(config.workerUrl);
  },
};

