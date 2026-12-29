import { clip, event, type ImplementInvocation, type RunEvent } from '@poof/events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sh } from './exec.js';
import { openPullRequest } from './github.js';
import { getAgent, newOutcome } from './agents/index.js';
import { PROOF_INSTRUCTIONS, prove } from './prove.js';
import { REPLAY_FILE, REPLAY_INSTRUCTIONS, replay } from './replay.js';
import { getCredential } from './secrets.js';
import { detectVerifyCommand, installCommand } from './verify.js';

const MAX_FIX_ATTEMPTS = 2;

const INSTRUCTIONS = `
You are running headless inside Poof's software factory, in an isolated, disposable workspace.
The repository is already cloned and on a fresh branch. Implement the owner's request in this repo.
- Keep the change focused on the request; follow the repo's existing style and conventions.
- Do NOT commit, push, create branches or open pull requests. Poof does that after you finish.
- Run the project's checks (lint / typecheck / tests) yourself when they exist, and fix what you broke.
- There is no human to answer questions mid-run: make reasonable assumptions and state them.
- Finish with a short summary in Markdown, starting with a one-line title, then bullet points of what
  changed and any assumptions. It becomes the pull-request description.`;

function prTitle(summary: string, prompt: string): string {
  const fromSummary = summary
    .split('\n')
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .find(Boolean);
  const base = fromSummary || prompt.split('\n')[0];
  return base.length > 72 ? `${base.slice(0, 69)}…` : base;
}

/**
 * The `implement` phase (§4.1, §4.2): clone → install → coding agent → verify, and for fixes of
 * production errors prove (D40), with ≤2 fix loops
 * → commit → push → open PR. Yields events as it goes and always ends with `phase_result`.
 */
export async function* implement(inv: ImplementInvocation): AsyncGenerator<RunEvent> {
  const started = Date.now();
  const token = inv.repo.token;
  const secrets = [token];
  const root = process.env.WORKSPACE_DIR ?? '/tmp/poof-work';
  const cwd = join(root, inv.runId);
  const authUrl = `https://x-access-token:${token}@github.com/${inv.repo.fullName}.git`;
  const fail = (summary: string, costUsd?: number) =>
    event({ type: 'phase_result', outcome: 'failed', summary, costUsd, durationMs: Date.now() - started });

  try {
    yield event({ type: 'status', step: 'credentials' });
    const agentImpl = getAgent(inv.agent.kind);
    const credential = await getCredential(inv.agent.secretId);
    secrets.push(credential);
    const limits = { maxBudgetUsd: inv.agent.maxBudgetUsd, maxTurns: inv.agent.maxTurns, disallowedTools: inv.agent.disallowedTools };

    yield event({ type: 'status', step: 'cloning', detail: `${inv.repo.fullName}@${inv.repo.baseBranch}` });
    await rm(cwd, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    const clone = await sh(
      `git clone --depth 50 --branch ${JSON.stringify(inv.repo.baseBranch)} ${JSON.stringify(authUrl)} ${JSON.stringify(cwd)}`,
      { cwd: root, secrets },
    );
    if (clone.code !== 0) return yield fail(`git clone failed:\n${clip(clone.output, 2000)}`);
    // Drop the token from .git/config so the agent can't read it.
    await sh(
      `git remote set-url origin https://github.com/${inv.repo.fullName}.git && git checkout -b ${JSON.stringify(inv.branch)} && git config user.name ${JSON.stringify(inv.author.name)} && git config user.email ${JSON.stringify(inv.author.email)}`,
      { cwd, secrets },
    );

    const pkgPath = join(cwd, 'package.json');
    const pkg = existsSync(pkgPath) ? readFileSync(pkgPath, 'utf8') : null;
    const verify = inv.verify ?? detectVerifyCommand(pkg);
    if (pkg) {
      const cmd = installCommand({
        packageLock: existsSync(join(cwd, 'package-lock.json')),
        pnpmLock: existsSync(join(cwd, 'pnpm-lock.yaml')),
        yarnLock: existsSync(join(cwd, 'yarn.lock')),
      });
      yield event({ type: 'status', step: 'installing', detail: cmd });
      const install = await sh(cmd, { cwd, secrets, timeoutMs: 10 * 60_000 });
      if (install.code !== 0) yield event({ type: 'error', message: `install failed (continuing):\n${clip(install.output, 2000)}` });
    }

    // The agent's replay file is for the clip only; it must not end up in the pull request.
    if (inv.requireProof) await sh(`echo '/${REPLAY_FILE}' >> .git/info/exclude`, { cwd, secrets });

    yield event({ type: 'status', step: 'implementing' });
    const agent = newOutcome();
    const contextNote = inv.context ? `\n\nContext from Poof:\n\`\`\`json\n${JSON.stringify(inv.context, null, 2)}\n\`\`\`` : '';
    const instructions = inv.requireProof ? `${INSTRUCTIONS}\n${PROOF_INSTRUCTIONS}\n${REPLAY_INSTRUCTIONS}` : INSTRUCTIONS;
    yield* agentImpl.run({ prompt: `${inv.prompt}${contextNote}`, cwd, credential, instructions, limits, outcome: agent });
    if (!agent.ok) return yield fail(`The agent did not finish successfully.${agent.summary ? `\n${agent.summary}` : ''}`);

    let verifyOk: boolean | undefined;
    let provenBy: string | undefined;
    let testFiles: string[] = [];
    for (let attempt = 1; verify || inv.requireProof; attempt++) {
      let problem: string | null = null;
      // Finding nothing to fix is a valid answer, even in a repo whose own checks already fail.
      if (inv.requireProof && (await sh('git add -A && git diff --cached --quiet HEAD', { cwd, secrets })).code === 0) break;
      if (verify) {
        yield event({ type: 'status', step: 'verifying', detail: verify });
        const v = await sh(verify, { cwd, secrets, timeoutMs: 10 * 60_000 });
        verifyOk = v.code === 0;
        yield event({ type: 'verify', command: verify, ok: verifyOk, output: clip(v.output), attempt });
        if (!verifyOk) problem = `The project's checks failed after your change.\n\nCommand: ${verify}\n\nOutput:\n\`\`\`\n${clip(v.output, 6000)}\n\`\`\``;
      }
      if (!problem && inv.requireProof) {
        yield event({ type: 'status', step: 'proving', detail: 'the regression test, on the fix and on the old code' });
        const proof = await prove({ cwd, summary: agent.summary, secrets });
        if (!proof) break;
        yield event({ type: 'proof', ...proof, fixedOutput: clip(proof.fixedOutput), oldOutput: clip(proof.oldOutput), attempt });
        if (proof.ok) [provenBy, testFiles] = [proof.command, proof.files];
        else problem = `Your regression test doesn't prove the fix: ${proof.reason}\n\nOutput with the fix:\n\`\`\`\n${clip(proof.fixedOutput, 3000)}\n\`\`\`\n\nOutput on the old code:\n\`\`\`\n${clip(proof.oldOutput, 3000)}\n\`\`\``;
      }
      if (!problem) break;
      if (attempt > MAX_FIX_ATTEMPTS) {
        // An unproven fix never reaches the owner as a PR; other changes do, marked as failing.
        if (inv.requireProof) return yield fail(`No PR was opened, because the fix isn't proven.\n\n${problem}\n\n---\n${agent.summary}`, agent.costUsd);
        break;
      }
      yield event({ type: 'status', step: 'fixing', detail: `attempt ${attempt} of ${MAX_FIX_ATTEMPTS}` });
      yield* agentImpl.run({
        prompt: `${problem}\n\nFix this, then finish with an updated summary.`,
        cwd,
        credential,
        instructions,
        resume: agent.sessionId,
        limits,
        outcome: agent,
      });
      if (inv.requireProof && !agent.ok) return yield fail(`No PR was opened: the agent stopped before proving the fix.\n${agent.summary}`, agent.costUsd);
    }

    if (provenBy) {
      yield event({ type: 'status', step: 'recording', detail: 'the error on the old code, then the same steps with the fix' });
      yield* replay({ cwd, secrets, testFiles });
    }

    const status = await sh('git add -A && git status --porcelain', { cwd, secrets });
    const files = status.output
      .split('\n')
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    if (files.length === 0) {
      return yield event({
        type: 'phase_result',
        outcome: 'no_changes',
        summary: agent.summary || 'The agent made no changes.',
        costUsd: agent.costUsd,
        durationMs: Date.now() - started,
      });
    }

    yield event({ type: 'status', step: 'pushing', detail: inv.branch });
    const title = prTitle(agent.summary, inv.prompt);
    const message = `${title}\n\nPoof run ${inv.runId}`;
    const commit = await sh(`git commit -q -F - <<'POOF_MSG'\n${message}\nPOOF_MSG\ngit rev-parse HEAD`, { cwd, secrets });
    if (commit.code !== 0) return yield fail(`git commit failed:\n${clip(commit.output, 2000)}`);
    const commitSha = commit.output.trim().split('\n').pop();
    const push = await sh(`git push ${JSON.stringify(authUrl)} HEAD:refs/heads/${inv.branch}`, { cwd, secrets });
    if (push.code !== 0) return yield fail(`git push failed:\n${clip(push.output, 2000)}`);

    const verifyLine =
      verifyOk === undefined ? '_No checks configured._' : verifyOk ? `✅ \`${verify}\` passed` : `❌ \`${verify}\` failed, see the run log`;
    const proofLine = provenBy ? `**Regression test:** \`${provenBy}\` fails on the old code and passes with this change\n\n` : '';
    const body = `${agent.summary}\n\n---\n**Request**\n> ${inv.prompt.split('\n').join('\n> ')}\n\n**Checks:** ${verifyLine}\n\n${proofLine}<sub>Opened by Poof run \`${inv.runId}\`.</sub>`;
    const pr = await openPullRequest({ token, fullName: inv.repo.fullName, head: inv.branch, base: inv.repo.baseBranch, title, body });

    yield event({
      type: 'phase_result',
      outcome: 'pr_opened',
      summary: agent.summary,
      pr,
      commitSha,
      filesChanged: files,
      verifyOk,
      costUsd: agent.costUsd,
      durationMs: Date.now() - started,
    });
  } catch (e) {
    yield fail(`Worker error: ${(e as Error).message}`.split(token).join('***'));
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}
