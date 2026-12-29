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
     runtime: lambda                # or ec2, see below
     services:
       - name: web                  # lowercase
         port: 3000                 # the port the app listens on inside the container
         health: /api/health
         dockerfile: Dockerfile     # optional, relative to the repo root
         context: .                 # optional
         memory: 512                # optional, MiB, 128-1024 (ec2 only)
         env: { NODE_ENV: production }   # optional; plain, non-secret values only
         secrets: [API_KEY]         # names only, for values the app reads from env (see .env.example)
         migrate: npx prisma migrate deploy   # optional, ec2 only, if the app has DB migrations
     postgres: { version: 17 }      # ec2 only, if the app needs Postgres; Poof sets DATABASE_URL

   Always write runtime. Use lambda (AWS Lambda; it stops when nobody uses the app, so it costs
   nothing then) unless the app needs something only ec2 (an always-on container) has:
   - a server that isn't Node.js, Postgres, a migrate command, or system packages at run time;
   - files it writes and must keep: on lambda only /tmp is writable, and it's lost between uses;
   - work outside a request: background jobs, timers, in-memory state shared between visitors,
     WebSockets, or a request longer than 60 seconds.
   For lambda, the image must start with \`node <file>\` (not npm start or a shell script), run on
   Node.js 24, use a glibc base image such as node:24-slim (not alpine), and have everything the app
   needs inside its WORKDIR; Poof runs that folder on Lambda, not the image. Next.js needs
   output: "standalone". Give your reason for the runtime in the PR description.
   If poof.yaml already has a deploy: section, keep its runtime, also when it names none.

   Exactly one service. Never put secret values anywhere in the repo. Don't use PORT,
   DATABASE_URL or POOF_* as env or secret names: Poof sets them.
4. Error logging. Poof collects what the container prints, so a failure that isn't printed is
   invisible in production. Review the server-side code for these failures:
   - critical: the app can't start or keep running, or data may be lost (startup, configuration,
     database connection, migrations, unhandled exceptions and rejections);
   - high: a user's request or a background job fails (unexpected 5xx, failed calls to a database
     or external API, a caught error that is swallowed or only turned into an error response).
   Where one isn't logged, add the logging: use the repo's logger if it has one, otherwise print
   one line of JSON to stderr with level ("fatal" for critical, "error" for high), errorType,
   message and stack. Count what the framework already prints as logged. Expected outcomes, such as
   invalid input or a 404, aren't errors. Never log secrets, tokens, request bodies, headers or
   personal data. Don't change what the app does, and don't add dependencies for this.
5. Build and start the app locally if you can, and check the health endpoint answers.

In the PR description, list the secrets the owner must set and anything you couldn't verify.
End it with a report on step 4 in exactly this format, one line per failure point, also when you
changed nothing. Poof reads it, so keep it when you update the summary. Use [ok] for already
logged, [added] for logging you added, and [missing] for a gap you left, with the reason:

## Error logging
- [ok] critical: src/server.ts: startup failure
- [added] high: src/api/orders.ts: failed payment API call
- [missing] high: src/jobs/sync.ts: failed sync, the error is hidden inside a library`;
