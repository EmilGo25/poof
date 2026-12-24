import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { allocatePorts, parseManifest, type PoofManifest } from '@poof/manifest';
import { GitHubService } from '../github/github.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isPortOpen } from './port-probe.js';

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
      include: { environments: { orderBy: { port: 'asc' } } },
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
        environments: await Promise.all(
          p.environments.map(async (e) => ({
            name: e.name,
            port: e.port,
            url: `http://localhost:${e.port}`,
            up: await isPortOpen(e.port),
          })),
        ),
      })),
    );
  }

  /** Repos the GitHub App can access, flagged when already registered. */
  async availableRepos() {
    const [repos, registered] = await Promise.all([
      this.github.listInstallationRepos(),
      this.prisma.project.findMany({ select: { repoPath: true } }),
    ]);
    const taken = new Set(registered.map((r) => r.repoPath.toLowerCase()));
    return repos.map((r) => ({ ...r, registered: taken.has(r.fullName.toLowerCase()) }));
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

  async remove(id: string): Promise<void> {
    const { count } = await this.prisma.project.deleteMany({ where: { id } });
    if (count === 0) throw new NotFoundException();
  }

  private async uniqueSlug(base: string): Promise<string> {
    for (let i = 1; ; i++) {
      const candidate = i === 1 ? base : `${base}-${i}`;
      if (!(await this.prisma.project.findUnique({ where: { slug: candidate } }))) return candidate;
    }
  }
}
