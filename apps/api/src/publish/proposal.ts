/**
 * The fixed prompt of the Publish proposal run (D37): the factory agent makes the repo
 * deployable and proposes a `deploy:` spec. Derived from the "Make a repo deployable" section
 * of .claude/skills/deploy-to-aws/SKILL.md. The agent never gets AWS access; Poof validates
 * the spec, shows the owner the cdk diff, and applies it after approval.
 */
export const PROPOSAL_PROMPT = `Make this repository deployable by Poof Publish, then stop. Change only what's needed.

1. Dockerfile at the repo root (or next to the app in a monorepo) that builds for linux/arm64:
   - multi-stage; install with the lockfile (npm ci / pnpm install --frozen-lockfile / pip install -r);
   - run as a non-root user; listen on 0.0.0.0 and on the port in $PORT;
   - no secrets in the image, no .env files copied in (add a .dockerignore with .env*, node_modules, .git).
   For Next.js: \`next start -p $PORT\` (or output: "standalone" with node server.js).
2. A health endpoint that returns 200 quickly without calling external services, e.g. /api/health
   returning {"ok":true}. If the app has a database, it may check that connection.
3. In poof.yaml (create it if missing, keep existing keys), a deploy: section. It is validated
   strictly; use only these keys:

   deploy:
     services:
       - name: web                  # lowercase
         port: 3000                 # the port the app listens on inside the container
         health: /api/health
         dockerfile: Dockerfile     # optional, relative to the repo root
         context: .                 # optional
         memory: 512                # optional, MiB, 128-1024
         env: { NODE_ENV: production }   # optional; plain, non-secret values only
         secrets: [API_KEY]         # names only, for values the app reads from env (see .env.example)
         migrate: npx prisma migrate deploy   # optional, only if the app has DB migrations
     postgres: { version: 17 }      # only if the app needs Postgres; Poof sets DATABASE_URL

   Exactly one service. Never put secret values anywhere in the repo. Don't use PORT,
   DATABASE_URL or POOF_* as env or secret names: Poof sets them.
4. Build and start the app locally if you can, and check the health endpoint answers.

In the PR description, list the secrets the owner must set and anything you couldn't verify.`;
