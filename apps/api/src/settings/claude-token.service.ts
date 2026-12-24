import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { CONFIG, type PoofConfig } from '../config/config.js';

/**
 * The owner's Claude subscription token lives only in AWS Secrets Manager (§4.5).
 * Poof writes it once from Settings; it is never returned, logged or stored locally.
 */
@Injectable()
export class ClaudeTokenService {
  private readonly sm: SecretsManagerClient;

  constructor(@Inject(CONFIG) private readonly config: PoofConfig) {
    this.sm = new SecretsManagerClient({ region: config.awsRegion });
  }

  async status(): Promise<{ configured: boolean; lastChangedAt: string | null; secretId: string }> {
    const [desc, value] = await Promise.all([
      this.sm.send(new DescribeSecretCommand({ SecretId: this.config.claudeTokenSecretId })),
      this.sm.send(new GetSecretValueCommand({ SecretId: this.config.claudeTokenSecretId })),
    ]);
    const configured = !!value.SecretString && !value.SecretString.trim().startsWith('{');
    return {
      configured,
      lastChangedAt: configured ? (desc.LastChangedDate?.toISOString() ?? null) : null,
      secretId: this.config.claudeTokenSecretId,
    };
  }

  async set(token: string): Promise<void> {
    const t = token.trim();
    // `claude setup-token` prints an OAuth token starting with sk-ant-oat…
    if (!/^sk-ant-[\w-]{20,}$/.test(t)) {
      throw new BadRequestException('That does not look like a Claude token (expected it to start with "sk-ant-").');
    }
    await this.sm.send(new PutSecretValueCommand({ SecretId: this.config.claudeTokenSecretId, SecretString: t }));
  }
}
