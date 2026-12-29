import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { allocatePorts, parseManifest, type PoofManifest } from '@poof/manifest';
import { GitHubService, type Repo } from '../github/github.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { deployedSpec } from '../publish/deployed.js';
import { ACTIVE_PUBLISH_STATES } from '../publish/graph.js';
import { isPortOpen } from './port-probe.js';

/** Run states that mean work is under way or waiting on the owner: factory runs, then Publish runs. */
const IN_PROGRESS = ['queued', 'implementing', 'awaiting_code_approval', 'in_qa', 'merging', ...ACTIVE_PUBLISH_STATES];

export interface RegisterProjectInput {
  repoFullName: string;
  name?: string;
  icon?: string;
}

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'project';

@Injectable()
export class ProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GitHubService,
  ) {}

  async list() {
    const projects = await this.prisma.project.findMany({
      include: {
        environments: { orderBy: { port: 'asc' } },
        releases: { where: { status: 'live' }, select: { env: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    return Promise.all(
      projects.map(async (p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        icon: p.icon,
        repo: { provider: p.repoProvider, path: p.repoPath, url: `https://github.com/${p.repoPath}` },
        bootstrapState: p.bootstrapState,
        hasManifest: p.manifest !== null,
        manifestErrors: p.manifestErrors,
        publish: { state: p.publishState, qaUrl: p.qaUrl, prodUrl: p.prodUrl },
        removable: await this.removable(p),
        environments: await Promise.all(
          p.environments.map(async (e) => {
            // Once Publish has a live release in this env, link to it on AWS instead of localhost.
            const hostedUrl = e.name === 'prod' ? p.prodUrl : e.name === 'qa' ? p.qaUrl : null;
            const hosted = !!hostedUrl && p.releases.some((r) => r.env === e.name);
            return hosted
              ? { name: e.name, port: e.port, url: hostedUrl, up: true, hosted: true }
              : { name: e.name, port: e.port, url: `http://localhost:${e.port}`, up: await isPortOpen(e.port), hosted: false };
          }),
        ),
      })),
    );
  }

  /**
   * Repos the owner can register: every repo the GitHub App can access, plus the owner's public
   * repos it can't access yet (access: 'needed', with where to grant it). Private repos the app
   * isn't installed on can't be listed by a GitHub App; the page links to the installation for those.
   */
  async availableRepos(ownerLogin: string) {
    const installations = await this.github.listInstallations();
    const [installed, publicRepos, registered] = await Promise.all([
      this.github.listInstallationRepos(installations),
      this.github.listOwnerPublicRepos(ownerLogin, installations),
      this.prisma.project.findMany({ select: { repoPath: true } }),
    ]);
    const taken = new Set(registered.map((r) => r.repoPath.toLowerCase()));
    const reachable = new Set(installed.map((r) => r.fullName.toLowerCase()));
    const ownerGrantUrl = await this.github.grantUrl(ownerLogin, installations);
    const view = (r: Repo, access: 'granted' | 'needed') => ({
      fullName: r.fullName,
      name: r.name,
      private: r.private,
      description: r.description,
      pushedAt: r.pushedAt,
      htmlUrl: r.htmlUrl,
      registered: taken.has(r.fullName.toLowerCase()),
      access,
      ...(access === 'needed' ? { grantUrl: ownerGrantUrl } : {}),
    });
    const repos = [
      ...installed.map((r) => view(r, 'granted')),
      ...publicRepos.filter((r) => !reachable.has(r.fullName.toLowerCase())).map((r) => view(r, 'needed')),
    ].sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''));
    return { repos, grantUrl: ownerGrantUrl };
  }

  /** Whether the GitHub App can reach a repo yet (polled while the owner grants access on GitHub). */
  async repoAccess(fullName: string) {
    return { granted: await this.github.isInstalled(fullName) };
  }

  async register(input: RegisterProjectInput) {
    const repos = await this.github.listInstallationRepos();
    const repo = repos.find((r) => r.fullName.toLowerCase() === input.repoFullName.toLowerCase());
    if (!repo) throw new NotFoundException(`The Poof GitHub App can't access ${input.repoFullName}. Install it there first.`);
    if (await this.prisma.project.findUnique({ where: { repoPath: repo.fullName } })) {
      throw new ConflictException(`${repo.fullName} is already registered`);
    }

    // Read poof.yaml if the repo already has one (most won't until the bootstrap run, D10).
    let manifest: PoofManifest | null = null;
    let manifestErrors: string[] = [];
    const text = await this.github.readFile(repo.installationId, repo.fullName, 'poof.yaml');
    if (text !== null) {
      const parsed = parseManifest(text);
      if (parsed.ok) manifest = parsed.manifest;
      else manifestErrors = parsed.errors;
    }

    const takenPorts = (await this.prisma.environment.findMany({ select: { port: true } })).map((e) => e.port);
    const ports = manifest?.envs
      ? { prod: manifest.envs.prod.port, qa: manifest.envs.qa.port }
      : allocatePorts(takenPorts);
    const clash = [ports.prod, ports.qa].find((p) => takenPorts.includes(p));
    if (clash) throw new ConflictException(`Port ${clash} from poof.yaml is already used by another project`);

    const slug = await this.uniqueSlug(slugify(input.name ?? manifest?.name ?? repo.name));
    const healthPath = manifest?.runtime?.health ?? '/';
    return this.prisma.project.create({
      data: {
        slug,
        name: input.name ?? manifest?.name ?? repo.name,
        icon: input.icon ?? manifest?.icon ?? null,
        repoProvider: 'github',
        repoPath: repo.fullName,
        defaultBranch: repo.defaultBranch,
        manifest: (manifest ?? undefined) as Prisma.InputJsonValue | undefined,
        manifestErrors,
        bootstrapState: manifest ? 'merged' : 'pending',
        environments: {
          create: [
            { name: 'prod', port: ports.prod, healthPath },
            { name: 'qa', port: ports.qa, healthPath },
          ],
        },
      },
      include: { environments: true },
    });
  }

  /**
   * Removes a registered project from Poof: its runs, history and settings (the GitHub repo isn't
   * touched). Only when nothing of it is in AWS (never published, or unpublished) and no run is
   * in progress; otherwise unpublish first, or finish or reject the run.
   */
  async remove(id: string): Promise<void> {
    const project = await this.prisma.project.findUnique({ where: { id } });
    if (!project) throw new NotFoundException();
    const check = await this.removable(project);
    if (!check.possible) throw new ConflictException(check.reason);
    await this.prisma.project.delete({ where: { id } });
  }

  /** Whether remove() would go ahead, and if not, why (shown on the card's X button). */
  private async removable(
    project: { id: string; deploySpec: unknown },
  ): Promise<{ deployed: boolean; possible: boolean; reason: string | null }> {
    if (await deployedSpec(this.prisma, project))
      return { deployed: true, possible: false, reason: 'Deployed to AWS: unpublish it first' };
    const active = await this.prisma.run.findFirst({
      where: { projectId: project.id, state: { in: [...IN_PROGRESS] } },
      select: { kind: true },
    });
    if (active)
      return {
        deployed: false,
        possible: false,
        reason: `A ${active.kind === 'change' ? 'factory' : active.kind} run is in progress or waiting for you`,
      };
    return { deployed: false, possible: true, reason: null };
  }

  private async uniqueSlug(base: string): Promise<string> {
    for (let i = 1; ; i++) {
      const candidate = i === 1 ? base : `${base}-${i}`;
      if (!(await this.prisma.project.findUnique({ where: { slug: candidate } }))) return candidate;
    }
  }
}
