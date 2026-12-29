import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { deployRuntimeSchema, deploySchema, type DeploySpec } from './deploy.js';

export * from './deploy.js';

/**
 * Schema for `poof.yaml`, the per-project manifest (docs/SYSTEM_DESIGN.md §4.3, §11).
 * Every section except `name` is optional: a freshly registered project has no
 * manifest yet, and the bootstrap run (§4.4) writes one.
 */

const port = z.number().int().min(1024).max(65535);

const repo = z.object({
  provider: z.enum(['github', 'gitlab']),
  path: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'expected "owner/name"'),
});

const processRuntime = z.object({
  mode: z.literal('process'),
  install: z.string().default('npm ci'),
  build: z.string().optional(),
  start: z.string(),
  health: z.string().default('/'),
});

const composeRuntime = z.object({
  mode: z.literal('compose'),
  file: z.string().default('docker-compose.yml'),
  public_service: z.string(),
  public_container_port: z.number().int().min(1).max(65535),
  health: z.string().default('/'),
});

const hybridApp = z.object({
  name: z.string(),
  cwd: z.string().default('.'),
  start: z.string(),
  port_env: z.string().default('PORT'),
  public: z.boolean().default(false),
  internal: z.boolean().default(false),
});

const hybridRuntime = z.object({
  mode: z.literal('hybrid'),
  install: z.string().default('npm ci'),
  build: z.string().optional(),
  compose: z.object({ file: z.string(), services: z.array(z.string()).min(1) }),
  apps: z
    .array(hybridApp)
    .min(1)
    .refine((apps) => apps.filter((a) => a.public).length === 1, 'exactly one app must be public'),
  migrate: z.string().optional(),
  health: z.string().default('/'),
});

export const runtimeSchema = z.discriminatedUnion('mode', [processRuntime, composeRuntime, hybridRuntime]);

const env = z.object({ port });

export const manifestSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes'),
    icon: z.string().optional(),
    repo: repo.optional(),
    runtime: runtimeSchema.optional(),
    envs: z.object({ prod: env, qa: env }).optional(),
    tools: z
      .object({
        mcp: z.string().url().optional(),
        openapi: z.string().optional(),
        confirm: z.array(z.string()).default([]),
      })
      .optional(),
    factory: z
      .object({
        plan_gate: z.enum(['always', 'auto', 'never']).default('auto'),
        verify: z.string().optional(),
        e2e: z.string().optional(),
      })
      .optional(),
    deploy: deploySchema.optional(),
    /**
     * Written by Poof into the copy the apply job reads, ignored in a repo's file: which runtime
     * each environment's address points at while an app moves from one to the other (D43).
     */
    serving: z.object({ qa: deployRuntimeSchema, prod: deployRuntimeSchema }).optional(),
    /** Also written by Poof: every secret has a QA value, so QA needs no access to the shared ones (D44). */
    qaOwnSecrets: z.boolean().optional(),
  })
  .refine((m) => !m.envs || m.envs.prod.port !== m.envs.qa.port, {
    message: 'prod and qa ports must differ',
    path: ['envs'],
  });

export type PoofManifest = z.infer<typeof manifestSchema>;
export type Runtime = z.infer<typeof runtimeSchema>;

export type ManifestResult =
  | { ok: true; manifest: PoofManifest }
  | { ok: false; errors: string[] };

/** Parse and validate the text of a `poof.yaml` file. Never throws. */
export function parseManifest(text: string): ManifestResult {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    return { ok: false, errors: [`invalid YAML: ${(e as Error).message}`] };
  }
  const result = manifestSchema.safeParse(raw);
  if (result.success) return { ok: true, manifest: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  };
}

export type DeployResult = { ok: true; deploy: DeploySpec } | { ok: false; errors: string[] };

/**
 * Read only the `deploy:` section of a `poof.yaml` (D37). Publish needs nothing else, and the
 * proposal agent may create a poof.yaml that has only this section, so the rest of the file
 * (including `name`) is neither required nor checked here. Never throws.
 */
export function parseDeploySection(text: string): DeployResult {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    return { ok: false, errors: [`invalid YAML: ${(e as Error).message}`] };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['(root): expected a mapping'] };
  }
  const section = (raw as Record<string, unknown>).deploy;
  if (section === undefined || section === null) return { ok: false, errors: ['no deploy: section'] };
  const result = deploySchema.safeParse(section);
  if (result.success) return { ok: true, deploy: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((i) => `deploy.${i.path.join('.')}`.replace(/\.$/, '') + `: ${i.message}`),
  };
}

/**
 * Port convention (D21): project N (0-based, in registration order) gets
 * prod = 3010 + 10·N and qa = prod + 1, leaving 3000 free for `npm run dev`.
 * Returns the first pair not already taken.
 */
export function allocatePorts(taken: Iterable<number>, base = 3010, step = 10): { prod: number; qa: number } {
  const used = new Set(taken);
  for (let prod = base; prod + 1 <= 65535; prod += step) {
    if (!used.has(prod) && !used.has(prod + 1)) return { prod, qa: prod + 1 };
  }
  throw new Error('no free port pair');
}
