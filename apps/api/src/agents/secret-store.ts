import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type PoofConfig } from '../config/config.js';

/** Where connection credentials live. AWS Secrets Manager in practice; faked in tests. */
export interface SecretStore {
  create(name: string, value: string): Promise<void>;
  put(name: string, value: string): Promise<void>;
  /** Scheduled deletion with a recovery window, so a mistake can be undone in AWS. */
  remove(name: string): Promise<void>;
  /** True when the secret holds a real value (not the CDK placeholder). Never returns the value. */
  isSet(name: string): Promise<boolean>;
}

export const SECRET_STORE = Symbol('SECRET_STORE');

@Injectable()
export class AwsSecretStore implements SecretStore {
  private readonly sm: SecretsManagerClient;

  constructor(@Inject(CONFIG) config: PoofConfig) {
    this.sm = new SecretsManagerClient({ region: config.awsRegion });
  }

  async create(name: string, value: string): Promise<void> {
    await this.sm.send(
      new CreateSecretCommand({
        Name: name,
        SecretString: value,
        Description: 'Poof agent connection credential (managed from Poof → Settings → Connections)',
        Tags: [{ Key: 'app', Value: 'poof' }],
      }),
    );
  }

  async put(name: string, value: string): Promise<void> {
    await this.sm.send(new PutSecretValueCommand({ SecretId: name, SecretString: value }));
  }

  async remove(name: string): Promise<void> {
    await this.sm.send(new DeleteSecretCommand({ SecretId: name, RecoveryWindowInDays: 7 }));
  }

  async isSet(name: string): Promise<boolean> {
    try {
      const v = await this.sm.send(new GetSecretValueCommand({ SecretId: name }));
      return !!v.SecretString && !v.SecretString.trim().startsWith('{');
    } catch (e) {
      if ((e as { name?: string }).name === 'ResourceNotFoundException') return false;
      throw e;
    }
  }
}
