import { Controller, Get, Inject } from '@nestjs/common';
import { Public } from '../auth/public.decorator.js';
import { CONFIG, type PoofConfig } from '../config/config.js';
import { GitHubAppStore } from '../github/github-app.store.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(CONFIG) private readonly config: PoofConfig,
    private readonly prisma: PrismaService,
    private readonly store: GitHubAppStore,
  ) {}

  /** Liveness plus setup status, so the shell can guide first-run setup. */
  @Public()
  @Get()
  async health() {
    let db = true;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      db = false;
    }
    const app = await this.store.get();
    return {
      ok: db,
      db,
      // The commit this API was built from (public repo), so deploys can check the new release is serving.
      commit: this.config.poofCommit ?? null,
      githubApp: app ? { slug: app.slug, url: app.html_url } : null,
      setupUrl: `${this.config.apiOrigin}/setup/github-app`,
      loginUrl: `${this.config.apiOrigin}/auth/github/login`,
    };
  }
}
