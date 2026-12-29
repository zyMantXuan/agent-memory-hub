import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const MAX_DIFF_BYTES = 128 * 1024;

function assertSafeBranchName(branch) {
  const b = String(branch ?? '').trim();
  if (!b || !/^[A-Za-z0-9._/-]{1,120}$/.test(b) || b.includes('..') || b.startsWith('-')) {
    throw new Error(`Invalid git branch name: "${branch}"`);
  }
  return b;
}

function sanitizeTaskSlug(taskId) {
  const raw = String(taskId ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!raw) throw new Error('taskId is required for worktree creation');
  return raw.slice(0, 24).replace(/-+$/, '');
}

async function runGit(args, cwd) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Isolated git worktree manager for Phase 3B.
 *
 * Safety invariants:
 * - Always validates that `repoPath` is a real git repository root and `baseBranch` exists.
 * - Creates every task in a dedicated sibling worktree directory and branch (`agent-task/<slug>`),
 *   never touching the user's main working tree.
 * - Never executes `git push`, `git merge`, or deletes user branches automatically.
 * - Uses `execFile('git', args)` with no shell interpolation.
 */
export class GitWorktreeManager {
  constructor(options = {}) {
    this.worktreesRoot = options.worktreesRoot ? path.resolve(String(options.worktreesRoot)) : null;
    this.branchPrefix = String(options.branchPrefix ?? 'agent-task/').trim();
    if (!/^[A-Za-z0-9._-]+\/$/.test(this.branchPrefix)) {
      throw new Error(`Invalid branchPrefix: ${this.branchPrefix}`);
    }
  }

  async inspectRepo(repoPath, baseBranch = 'main') {
    const resolved = path.resolve(String(repoPath));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Repository directory does not exist: ${resolved}`);
    }
    const { stdout: topLevel } = await runGit(['rev-parse', '--show-toplevel'], resolved);
    const repoRoot = path.resolve(topLevel);
    const branch = assertSafeBranchName(baseBranch);
    const { stdout: baseCommit } = await runGit(['rev-parse', '--verify', `${branch}^{commit}`], repoRoot);
    return { repoRoot, baseBranch: branch, baseCommit };
  }

  _defaultWorktreePath(repoRoot, taskId) {
    const slug = sanitizeTaskSlug(taskId);
    const repoName = path.basename(repoRoot).replace(/[^A-Za-z0-9._-]+/g, '-') || 'repo';
    const root = this.worktreesRoot ?? path.join(path.dirname(repoRoot), '.agent-worktrees', repoName);
    return path.join(root, `task-${slug}`);
  }

  async ensureTaskWorktree({ repoPath, baseBranch = 'main', taskId, existingWorktreePath = null, existingBranch = null }) {
    const { repoRoot, baseCommit } = await this.inspectRepo(repoPath, baseBranch);
    const slug = sanitizeTaskSlug(taskId);
    const branch = assertSafeBranchName(existingBranch || `${this.branchPrefix}${slug}`);
    const worktreePath = path.resolve(existingWorktreePath || this._defaultWorktreePath(repoRoot, taskId));

    // Guard: worktreePath must never equal repoRoot itself.
    if (worktreePath.toLowerCase() === repoRoot.toLowerCase()) {
      throw new Error('Refusing to use the main repository root as a task worktree');
    }

    // Idempotent reuse when retrying or recovering an existing valid worktree.
    if (fs.existsSync(worktreePath) && fs.existsSync(path.join(worktreePath, '.git'))) {
      const headCommit = await this.getHeadCommit(worktreePath);
      return {
        repoPath: repoRoot,
        worktreePath,
        branch,
        baseCommit,
        headCommit,
        reused: true,
      };
    }

    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    // Check if the task branch already exists (e.g., worktree directory was cleaned up earlier, branch kept).
    let branchExists = false;
    try {
      await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      await runGit(['worktree', 'add', worktreePath, branch], repoRoot);
    } else {
      await runGit(['worktree', 'add', '-b', branch, worktreePath, baseCommit], repoRoot);
    }

    const headCommit = await this.getHeadCommit(worktreePath);
    return {
      repoPath: repoRoot,
      worktreePath,
      branch,
      baseCommit,
      headCommit,
      reused: false,
    };
  }

  async getHeadCommit(worktreePath) {
    const { stdout } = await runGit(['rev-parse', 'HEAD'], path.resolve(worktreePath));
    return stdout;
  }

  async getChangedFiles(worktreePath, baseCommit) {
    const cwd = path.resolve(worktreePath);
    const files = new Set();
    if (baseCommit) {
      try {
        const { stdout } = await runGit(['diff', '--name-only', `${baseCommit}...HEAD`], cwd);
        for (const line of stdout.split(/\r?\n/)) {
          if (line.trim()) files.add(line.trim().replaceAll('\\', '/'));
        }
      } catch {
        // Ignore if baseCommit is unreachable.
      }
    }
    const { stdout: statusOut } = await runGit(['status', '--porcelain'], cwd);
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = line.slice(3).trim();
      if (entry) files.add(entry.replaceAll('\\', '/'));
    }
    return [...files];
  }

  /**
   * Read-only unified diff relative to `baseCommit`, including both committed
   * branch changes and uncommitted working tree edits, safely capped in size.
   */
  async getDiff(worktreePath, baseCommit, maxBytes = MAX_DIFF_BYTES) {
    const cwd = path.resolve(worktreePath);
    const chunks = [];
    if (baseCommit) {
      try {
        const { stdout: committed } = await runGit(['diff', `${baseCommit}...HEAD`], cwd);
        if (committed) chunks.push(committed);
      } catch {
        // Ignore if baseCommit not present.
      }
    }
    try {
      const { stdout: unstaged } = await runGit(['diff'], cwd);
      if (unstaged) chunks.push(`# Unstaged changes\n${unstaged}`);
    } catch {
      // Ignore.
    }
    try {
      const { stdout: untracked } = await runGit(['ls-files', '--others', '--exclude-standard'], cwd);
      if (untracked) chunks.push(`# Untracked files\n${untracked}`);
    } catch {
      // Ignore.
    }
    const combined = chunks.join('\n\n').trim();
    if (Buffer.byteLength(combined, 'utf8') > maxBytes) {
      return `${combined.slice(0, maxBytes)}\n\n...[diff truncated at ${maxBytes} bytes]`;
    }
    return combined;
  }

  /**
   * Remove a task worktree directory and prune git metadata.
   * Phase 3 safety: NEVER deletes branches by default (`deleteBranch` is ignored/blocked unless explicitly false).
   */
  async cleanupTaskWorktree({ repoPath, worktreePath }) {
    const repoRoot = path.resolve(String(repoPath));
    const target = path.resolve(String(worktreePath));
    if (target.toLowerCase() === repoRoot.toLowerCase()) {
      throw new Error('Refusing to remove the main repository root');
    }
    if (fs.existsSync(target)) {
      try {
        await runGit(['worktree', 'remove', '--force', target], repoRoot);
      } catch {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
    await runGit(['worktree', 'prune'], repoRoot);
    return { removed: true, worktreePath: target, branchDeleted: false };
  }
}
