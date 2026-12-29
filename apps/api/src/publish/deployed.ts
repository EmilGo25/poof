import type { DeploySpec } from '@poof/manifest';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The spec of whatever this project has in AWS, or null when nothing is there (D37): the applied
 * spec, or else the one from the last publish/release run that started Apply (a stack can exist
 * even when Apply failed), counting only runs since the last completed unpublish.
 */
export async function deployedSpec(
  prisma: PrismaService,
  project: { id: string; deploySpec: unknown },
): Promise<DeploySpec | null> {
  if (project.deploySpec) return project.deploySpec as DeploySpec;
  const lastUnpublish = await prisma.run.findFirst({
    where: { projectId: project.id, kind: 'unpublish', state: 'live' },
    orderBy: { createdAt: 'desc' },
  });
  const applied = await prisma.run.findFirst({
    where: {
      projectId: project.id,
      kind: { in: ['publish', 'release'] },
      stages: { some: { key: 'apply', startedAt: { not: null } } },
      ...(lastUnpublish ? { createdAt: { gt: lastUnpublish.createdAt } } : {}),
    },
    orderBy: { createdAt: 'desc' },
  });
  return ((applied?.data as { spec?: DeploySpec } | null)?.spec) ?? null;
}
