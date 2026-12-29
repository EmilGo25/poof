import { z } from 'zod';

/**
 * The `deploy:` section of `poof.yaml` (D37, docs/SYSTEM_DESIGN.md §4.6).
 *
 * It is written by an agent and turned into AWS resources by Poof, so it is closed:
 * every object is strict (unknown keys are errors), and it can only describe what the
 * v1 building-block catalog offers. Integrations, workers, cron and buckets are v2 and
 * are rejected until their blocks exist.
 */

/** Env var and secret names: what a shell and Docker env files accept. */
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Set by Poof on every container; a spec can't override them. */
export const RESERVED_ENV = ['PORT', 'DATABASE_URL', 'POOF_ENV', 'POOF_PROJECT', 'POOF_RELEASE'] as const;

const envName = z
  .string()
  .regex(ENV_NAME, 'UPPER_SNAKE_CASE, at most 64 characters')
  .refine((n) => !n.startsWith('AWS_LAMBDA_'), 'AWS_LAMBDA_ names are reserved by Lambda');

const repoPath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'), {
    message: 'must be a relative path inside the repo',
  });

const service = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, 'lowercase letters, digits and dashes'),
  dockerfile: repoPath.default('Dockerfile'),
  context: repoPath.default('.'),
  /** The port the app listens on inside the container. */
  port: z.number().int().min(1).max(65535),
  health: z
    .string()
    .max(200)
    .regex(/^\/\S*$/, 'a path starting with /')
    .default('/'),
  public: z.boolean().default(true),
  /** Container memory limit in MiB on the shared projects host. Lambda sizes itself and ignores it. */
  memory: z.number().int().min(128).max(1024).default(512),
  env: z.record(envName, z.string().max(1000).regex(/^[^\r\n]*$/, 'one line')).default({}),
  /** Names only. The owner sets the values in Poof; they never live in the repo. */
  secrets: z.array(envName).max(20).default([]),
  /** Run by Poof in a one-off container from the new image, before the swap. */
  migrate: z.string().min(1).max(500).optional(),
});

/**
 * Where a published app runs (D43). `lambda`: AWS Lambda Web Functions, Node.js only; scales to
 * zero, so an unused app costs nothing. `ec2`: a container on the always-on projects host.
 */
export const RUNTIMES = ['lambda', 'ec2'] as const;
export const deployRuntimeSchema = z.enum(RUNTIMES);
export type DeployRuntime = z.infer<typeof deployRuntimeSchema>;

export const deploySchema = z
  .strictObject({
    /** No default here on purpose: specs from before D43 don't have it, and they run on ec2 (runtimeOf). */
    runtime: deployRuntimeSchema.optional(),
    services: z
      .array(service)
      .length(1, 'v1 supports exactly one service')
      .refine((s) => s.every((x) => x.public), 'v1 supports only a public service'),
    postgres: z
      .strictObject({ version: z.union([z.literal(16), z.literal(17)]).default(17) })
      .optional(),
  })
  .superRefine((spec, ctx) => {
    if (spec.runtime === 'lambda') {
      const needsHost = (path: (string | number)[], what: string) =>
        ctx.addIssue({ code: 'custom', path, message: `${what} needs runtime: ec2` });
      if (spec.postgres) needsHost(['postgres'], 'Postgres');
      spec.services.forEach((svc, i) => svc.migrate && needsHost(['services', i, 'migrate'], 'a migrate command'));
    }
    spec.services.forEach((svc, i) => {
      const at = (key: string) => ['services', i, key];
      for (const name of Object.keys(svc.env)) {
        if ((RESERVED_ENV as readonly string[]).includes(name)) {
          ctx.addIssue({ code: 'custom', path: [...at('env'), name], message: `${name} is set by Poof` });
        }
        if (svc.secrets.includes(name)) {
          ctx.addIssue({ code: 'custom', path: [...at('env'), name], message: `${name} is also a secret` });
        }
      }
      const seen = new Set<string>();
      for (const name of svc.secrets) {
        if ((RESERVED_ENV as readonly string[]).includes(name)) {
          ctx.addIssue({ code: 'custom', path: at('secrets'), message: `${name} is set by Poof` });
        }
        if (seen.has(name)) ctx.addIssue({ code: 'custom', path: at('secrets'), message: `${name} is listed twice` });
        seen.add(name);
      }
    });
  });

export type DeploySpec = z.infer<typeof deploySchema>;
export type DeployService = DeploySpec['services'][number];

/** The spec's runtime. Specs from before D43 name none and keep running on the projects host. */
export const runtimeOf = (spec: Pick<DeploySpec, 'runtime'>): DeployRuntime => spec.runtime ?? 'ec2';

/** The two environments every published project gets (D37). */
export const DEPLOY_ENVS = ['qa', 'prod'] as const;
export type DeployEnv = (typeof DEPLOY_ENVS)[number];

/** Every secret name the spec asks for, deduplicated and sorted. */
export function secretNames(spec: DeploySpec): string[] {
  return [...new Set(spec.services.flatMap((s) => s.secrets))].sort();
}
