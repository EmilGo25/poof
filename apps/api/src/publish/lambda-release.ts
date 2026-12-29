import type { DeployEnv, DeploySpec } from '@poof/manifest';
import type { JobStatus } from './cloud.js';

export type LambdaEndpoint = 'live' | 'next';

/** What a release of an app on Lambda needs from AWS (D42). Part of ProjectsCloud. */
export interface LambdaCloud {
  /** Creates a revision from the package the build job uploaded. Returns its id. */
  createRevision(o: { project: string; env: DeployEnv; tag: string; spec: DeploySpec }): Promise<string>;
  revision(project: string, env: DeployEnv, id: string): Promise<{ status: JobStatus; detail: string }>;
  /** `succeeded` once the endpoint sends all its traffic to this revision. */
  endpoint(project: string, env: DeployEnv, name: LambdaEndpoint, revisionId: string): Promise<{ status: JobStatus | 'other'; detail: string }>;
  pointEndpoint(project: string, env: DeployEnv, name: LambdaEndpoint, revisionId: string): Promise<void>;
  /** A signed GET to the `next` endpoint, which nothing else can reach. */
  probeNext(project: string, env: DeployEnv, path: string): Promise<{ ok: boolean; detail: string }>;
  /** The environment's last log lines since `from`, for a failed release. */
  lambdaLog(project: string, env: DeployEnv, from: Date): Promise<string>;
}

/** Where a release is, kept in the stage between ticks. */
export interface LambdaReleaseState {
  revisionId?: string;
  /** Endpoints already told to move, so a failed move isn't repeated forever. */
  asked?: LambdaEndpoint[];
  checked?: boolean;
  probes?: number;
}

export type LambdaStep =
  | { status: 'running'; detail: string; state: LambdaReleaseState }
  | { status: 'succeeded' }
  | { status: 'failed'; detail: string };

const MAX_PROBES = 6;

/**
 * One tick of a release: new revision → `next` endpoint → health check → `live` endpoint. A
 * revision whose app crashes still becomes active, so only the check tells whether it works. Any
 * failure before the last step leaves the running version serving, as release.sh does on the host.
 */
export async function lambdaRelease(
  cloud: LambdaCloud,
  o: { project: string; env: DeployEnv; tag: string; spec: DeploySpec },
  s: LambdaReleaseState,
): Promise<LambdaStep> {
  const { project, env } = o;
  if (!s.revisionId) {
    const revisionId = await cloud.createRevision(o);
    return { status: 'running', detail: `creating the ${env} version`, state: { revisionId } };
  }
  const id = s.revisionId;
  const unchanged = 'the running version is unchanged';

  const move = async (name: LambdaEndpoint, detail: string): Promise<LambdaStep | null> => {
    const at = await cloud.endpoint(project, env, name, id);
    if (at.status === 'succeeded') return null;
    if (at.status === 'failed' && s.asked?.includes(name)) return { status: 'failed', detail: `${at.detail}; ${unchanged}` };
    if (at.status === 'running' || s.asked?.includes(name)) return { status: 'running', detail, state: s };
    await cloud.pointEndpoint(project, env, name, id);
    return { status: 'running', detail, state: { ...s, asked: [...(s.asked ?? []), name] } };
  };

  if (!s.checked) {
    const revision = await cloud.revision(project, env, id);
    if (revision.status === 'failed') return { status: 'failed', detail: `${revision.detail}; ${unchanged}` };
    if (revision.status === 'running') return { status: 'running', detail: `creating the ${env} version`, state: s };

    const moving = await move('next', `starting the new ${env} version`);
    if (moving) return moving;

    const { health } = o.spec.services[0];
    const probe = await cloud.probeNext(project, env, health);
    if (!probe.ok) {
      const probes = (s.probes ?? 0) + 1;
      if (probes >= MAX_PROBES) return { status: 'failed', detail: `the new version didn't answer ${health}: ${probe.detail}; ${unchanged}` };
      return { status: 'running', detail: `waiting for the new version to answer (${probes}/${MAX_PROBES}): ${probe.detail}`, state: { ...s, probes } };
    }
    s = { ...s, checked: true };
  }
  return (await move('live', `moving ${env} to the new version`)) ?? { status: 'succeeded' };
}
