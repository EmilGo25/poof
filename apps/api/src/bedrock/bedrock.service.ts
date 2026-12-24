import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type PoofConfig } from '../config/config.js';
import { classifyBedrockError, type BedrockAccess } from './bedrock-status.js';

export interface BedrockStatus {
  modelId: string;
  region: string;
  access: BedrockAccess | 'unknown';
  message: string;
  checkedAt: string | null;
  /** Earliest time another check may run; no tight retry loops while access propagates. */
  nextCheckAt: string | null;
}

const RECHECK_AFTER_FAILURE_MS = 5 * 60_000;

/**
 * Claude on Bedrock for the chat orchestrator (D19, D22). Checks are explicit and
 * rate-limited: each one is a single tiny Converse call (maxTokens 10).
 */
@Injectable()
export class BedrockService {
  private readonly client: BedrockRuntimeClient;
  private status: BedrockStatus;
  private inflight: Promise<BedrockStatus> | null = null;

  constructor(@Inject(CONFIG) private readonly config: PoofConfig) {
    // Credentials come from the default chain (AWS_PROFILE=poof → `aws login`); never from code.
    this.client = new BedrockRuntimeClient({ region: config.awsRegion, maxAttempts: 3, retryMode: 'adaptive' });
    this.status = {
      modelId: config.bedrockChatModelId,
      region: config.awsRegion,
      access: 'unknown',
      message: 'Not checked yet.',
      checkedAt: null,
      nextCheckAt: null,
    };
  }

  get(): BedrockStatus {
    return this.status;
  }

  async check(): Promise<BedrockStatus> {
    if (this.status.nextCheckAt && Date.parse(this.status.nextCheckAt) > Date.now()) return this.status;
    this.inflight ??= this.runCheck().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async runCheck(): Promise<BedrockStatus> {
    const now = new Date();
    try {
      const res = await this.client.send(
        new ConverseCommand({
          modelId: this.config.bedrockChatModelId,
          messages: [{ role: 'user', content: [{ text: 'Reply with exactly: poof ok' }] }],
          inferenceConfig: { maxTokens: 10 },
        }),
      );
      const text = res.output?.message?.content?.[0]?.text?.trim() ?? '';
      this.status = { ...this.status, access: 'ready', message: `Model replied: "${text}"`, checkedAt: now.toISOString(), nextCheckAt: null };
    } catch (e) {
      const { access, message } = classifyBedrockError(e);
      this.status = {
        ...this.status,
        access,
        message,
        checkedAt: now.toISOString(),
        nextCheckAt: new Date(now.getTime() + RECHECK_AFTER_FAILURE_MS).toISOString(),
      };
    }
    return this.status;
  }
}
