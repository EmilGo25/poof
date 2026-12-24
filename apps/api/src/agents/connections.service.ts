import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { createSseParser, type AgentSpec, type RunEvent } from '@poof/events';
import { randomUUID } from 'node:crypto';
import { CONFIG, type PoofConfig } from '../config/config.js';
import type { AgentConnection } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WORKER_CLIENT, type WorkerClient } from '../runs/worker.client.js';
import { findAuthKind } from './agent-kinds.js';
import { SECRET_STORE, type SecretStore } from './secret-store.js';

export type ConnectionView = Omit<AgentConnection, 'secretId' | 'ownsSecret'> & { agentLabel: string; authLabel: string };

export interface AgentPolicy {
  agentConnectionId: string | null;
  maxBudgetUsd: number | null;
  maxTurns: number | null;
  disallowedTools: string[];
}

/**
 * Agent connections (Settings → Connections) and the per-project agent policy. The credential
 * goes straight to Secrets Manager; Poof keeps only metadata and never returns the value.
 */
@Injectable()
export class ConnectionsService implements OnApplicationBootstrap {
  private readonly log = new Logger(ConnectionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(WORKER_CLIENT) private readonly worker: WorkerClient,
    @Inject(CONFIG) private readonly config: PoofConfig,
  ) {}

  /** Carry the phase-1 token (CDK-managed secret) over as the first connection. */
  async onApplicationBootstrap(): Promise<void> {
    if ((await this.prisma.agentConnection.count()) > 0) return;
    const legacy = this.config.claudeTokenSecretId;
    try {
      if (!(await this.secrets.isSet(legacy))) return;
    } catch (e) {
      this.log.warn(`could not check the legacy Claude token secret: ${(e as Error).message}`);
      return;
    }
    await this.prisma.agentConnection.create({
      data: {
        agent: 'claude-code',
        authKind: 'subscription_token',
        label: 'Claude subscription',
        secretId: legacy,
        ownsSecret: false,
        isDefault: true,
        credentialSetAt: new Date(),
      },
    });
    this.log.log('imported the existing Claude token as the default connection');
  }

  // ---------- connections ----------

  async list(): Promise<ConnectionView[]> {
    const rows = await this.prisma.agentConnection.findMany({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
    return rows.map((r) => this.view(r));
  }

  async create(input: { agent: string; authKind: string; label: string; credential: string; makeDefault?: boolean }) {
    this.validate(input.agent, input.authKind, input.credential);
    const id = randomUUID();
    const secretId = `poof/${this.config.stage}/agents/${id}`;
    await this.secrets.create(secretId, input.credential.trim());
    const isFirst = (await this.prisma.agentConnection.count()) === 0;
    const row = await this.prisma.$transaction(async (tx) => {
      if (input.makeDefault && !isFirst) await tx.agentConnection.updateMany({ data: { isDefault: false } });
      return tx.agentConnection.create({
        data: {
          id,
          agent: input.agent,
          authKind: input.authKind,
          label: input.label,
          secretId,
          isDefault: isFirst || !!input.makeDefault,
          credentialSetAt: new Date(),
        },
      });
    });
    return this.view(row);
  }

  async replaceCredential(id: string, credential: string) {
    const row = await this.find(id);
    this.validate(row.agent, row.authKind, credential);
    await this.secrets.put(row.secretId, credential.trim());
    const updated = await this.prisma.agentConnection.update({
      where: { id },
      data: { credentialSetAt: new Date(), status: 'unverified', statusDetail: null, plan: null },
    });
    return this.view(updated);
  }

  async rename(id: string, label: string) {
    await this.find(id);
    return this.view(await this.prisma.agentConnection.update({ where: { id }, data: { label } }));
  }

  async makeDefault(id: string) {
    await this.find(id);
    await this.prisma.$transaction([
      this.prisma.agentConnection.updateMany({ data: { isDefault: false } }),
      this.prisma.agentConnection.update({ where: { id }, data: { isDefault: true } }),
    ]);
    return this.list();
  }

  /**
   * Deletes Poof's copy of the credential. Secrets Poof created are scheduled for deletion
   * (7-day recovery window); the CDK-managed legacy secret is reset to its placeholder.
   * Revoking the token itself is done at the provider (e.g. claude.ai).
   */
  async remove(id: string) {
    const row = await this.find(id);
    const active = await this.prisma.run.count({
      where: { agentConnectionId: id, state: { in: ['queued', 'implementing'] } },
    });
    if (active) throw new ConflictException('A run is using this connection right now. Wait for it to finish.');
    if (row.ownsSecret) await this.secrets.remove(row.secretId);
    else await this.secrets.put(row.secretId, '{"unset":true}');
    await this.prisma.agentConnection.delete({ where: { id } });
    if (row.isDefault) {
      const next = await this.prisma.agentConnection.findFirst({ orderBy: { createdAt: 'asc' } });
      if (next) await this.prisma.agentConnection.update({ where: { id: next.id }, data: { isDefault: true } });
    }
  }

  /** Runs one minimal agent turn on the worker (no repo, no tools) to prove the credential works. */
  async test(id: string) {
    const row = await this.find(id);
    let auth: Extract<RunEvent, { type: 'auth' }> | undefined;
    let result: Extract<RunEvent, { type: 'phase_result' }> | undefined;
    const errors: string[] = [];
    try {
      const parse = createSseParser();
      const inv = { runId: randomUUID(), phase: 'check' as const, agent: { kind: 'claude-code' as const, secretId: row.secretId } };
      for await (const chunk of this.worker.invoke(inv)) {
        for (const e of parse(chunk)) {
          if (e.type === 'auth') auth = e;
          if (e.type === 'phase_result') result = e;
          if (e.type === 'error') errors.push(e.message);
        }
      }
    } catch (e) {
      errors.push((e as Error).message);
    }
    const ok = result?.outcome === 'check_ok' && !!auth;
    const detail = ok ? auth!.detail : (result?.summary ?? errors.join('; ')) || 'No answer from the worker';
    const updated = await this.prisma.agentConnection.update({
      where: { id },
      data: { status: ok ? 'ok' : 'error', statusDetail: detail.slice(0, 500), plan: auth?.plan ?? row.plan, lastCheckedAt: new Date() },
    });
    return { ok, subscription: auth?.subscription ?? null, detail, costUsd: result?.costUsd ?? null, connection: this.view(updated) };
  }

  /** Called by the run orchestrator when a run's worker reports how it authenticated. */
  async recordUse(id: string, auth: Extract<RunEvent, { type: 'auth' }>) {
    await this.prisma.agentConnection.update({
      where: { id },
      data: {
        lastUsedAt: new Date(),
        status: 'ok',
        statusDetail: auth.detail.slice(0, 500),
        plan: auth.plan ?? undefined,
      },
    });
  }

  // ---------- per-project policy ----------

  async getPolicy(slug: string): Promise<AgentPolicy> {
    const p = await this.prisma.project.findUnique({ where: { slug } });
    if (!p) throw new NotFoundException(`No project "${slug}"`);
    return { agentConnectionId: p.agentConnectionId, maxBudgetUsd: p.maxBudgetUsd, maxTurns: p.maxTurns, disallowedTools: p.disallowedTools };
  }

  async setPolicy(slug: string, policy: AgentPolicy): Promise<AgentPolicy> {
    if (policy.agentConnectionId) await this.find(policy.agentConnectionId);
    const p = await this.prisma.project.update({ where: { slug }, data: policy }).catch(() => {
      throw new NotFoundException(`No project "${slug}"`);
    });
    return { agentConnectionId: p.agentConnectionId, maxBudgetUsd: p.maxBudgetUsd, maxTurns: p.maxTurns, disallowedTools: p.disallowedTools };
  }

  /** The connection + limits a run of this project uses. Throws a clear error when none is set up. */
  async resolveForProject(projectId: string): Promise<{ connectionId: string; spec: AgentSpec }> {
    const p = await this.prisma.project.findUniqueOrThrow({ where: { id: projectId }, include: { agentConnection: true } });
    const conn = p.agentConnection ?? (await this.prisma.agentConnection.findFirst({ where: { isDefault: true } }));
    if (!conn) throw new BadRequestException('No coding agent is connected. Add one in Settings → Connections.');
    return {
      connectionId: conn.id,
      spec: {
        kind: conn.agent as AgentSpec['kind'],
        secretId: conn.secretId,
        maxBudgetUsd: p.maxBudgetUsd ?? undefined,
        maxTurns: p.maxTurns ?? undefined,
        disallowedTools: p.disallowedTools.length ? p.disallowedTools : undefined,
      },
    };
  }

  // ---------- helpers ----------

  private async find(id: string): Promise<AgentConnection> {
    const row = await this.prisma.agentConnection.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('No such connection');
    return row;
  }

  private validate(agent: string, authKind: string, credential: string) {
    const found = findAuthKind(agent, authKind);
    if (!found) throw new BadRequestException(`Unsupported agent or sign-in method: ${agent} / ${authKind}`);
    if (!found.auth.pattern.test(credential.trim())) {
      throw new BadRequestException(`That doesn't look like a ${found.auth.label} credential (expected ${found.auth.placeholder}).`);
    }
  }

  private view(r: AgentConnection): ConnectionView {
    const { secretId: _s, ownsSecret: _o, ...rest } = r;
    const found = findAuthKind(r.agent, r.authKind);
    return { ...rest, agentLabel: found?.agent.label ?? r.agent, authLabel: found?.auth.label ?? r.authKind };
  }
}
