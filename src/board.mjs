// board.mjs — shared coordination state for multiple coding agents.
//
// The "board" is a single JSON file in a directory that lives OUTSIDE any git
// worktree (default: ~/.agent-coord). Because every agent — Claude Code, Codex,
// or anything else — points at the same board, they can see each other's file
// locks, task claims, and status messages even when each runs in its own
// worktree.
//
// This module is dependency-free on purpose: it is imported by the MCP server,
// the Claude PreToolUse hook, and the CLI, all of which must start instantly
// and never require `npm install`.

import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import fs from "node:fs";

// ---------------------------------------------------------------------------
// Config (all overridable via environment)
// ---------------------------------------------------------------------------

export const DIR = process.env.AGENT_COORD_DIR || join(homedir(), ".agent-coord");
export const BOARD_PATH = join(DIR, "board.json");
const LOCK_DIR = join(DIR, ".board.lock"); // mkdir-based mutex for writers

/** Identity of the agent running this process, e.g. "claude" or "codex". */
export const AGENT = process.env.AGENT_COORD_AGENT || "unknown";

const DEFAULT_LOCK_TTL_MIN = num(process.env.AGENT_COORD_LOCK_TTL_MINUTES, 120);
const MAX_MESSAGES = num(process.env.AGENT_COORD_MAX_MESSAGES, 50);

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

// ---------------------------------------------------------------------------
// Project scoping
// ---------------------------------------------------------------------------

// Locks are scoped to a "project" so unrelated repos sharing one board never
// collide. The project id is the basename of the git top-level directory,
// which is identical across worktrees of the same repo.

export function gitTopLevel(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/** Project id for a directory. Override with AGENT_COORD_PROJECT. */
export function projectOf(cwd = process.cwd()) {
  if (process.env.AGENT_COORD_PROJECT) return process.env.AGENT_COORD_PROJECT;
  const top = gitTopLevel(cwd);
  return top ? top.split("/").filter(Boolean).pop() : "default";
}

/**
 * Given an absolute file path, return { project, rel } where `rel` is the path
 * relative to its git root. Locking on the repo-relative path is what lets a
 * lock in worktree A block an edit to the "same" file in worktree B.
 */
export function locate(filePath) {
  const top = gitTopLevel(dirname(filePath));
  if (top && filePath.startsWith(top + "/")) {
    return {
      project: process.env.AGENT_COORD_PROJECT || top.split("/").filter(Boolean).pop(),
      rel: filePath.slice(top.length + 1),
    };
  }
  return { project: projectOf(), rel: filePath };
}

// ---------------------------------------------------------------------------
// Glob matching (tiny, no deps)
// ---------------------------------------------------------------------------

export function globToRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp("^" + re + "$");
}

export function pathMatches(globs, rel) {
  return globs.some((g) => globToRegex(g).test(rel));
}

/** Static (pre-wildcard) prefix of a glob, used for fuzzy claim-time overlap. */
function staticPrefix(glob) {
  const star = glob.search(/[*?]/);
  const head = star === -1 ? glob : glob.slice(0, star);
  return head.replace(/\/[^/]*$/, "/"); // back off to last complete segment
}

function globsOverlap(a, b) {
  if (a === b) return true;
  const pa = staticPrefix(a);
  const pb = staticPrefix(b);
  return pa.startsWith(pb) || pb.startsWith(pa);
}

// ---------------------------------------------------------------------------
// Persistence (atomic, multi-process safe)
// ---------------------------------------------------------------------------

function emptyBoard() {
  return { version: 1, locks: [], tasks: [], messages: [] };
}

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function readRaw() {
  try {
    const board = JSON.parse(fs.readFileSync(BOARD_PATH, "utf8"));
    board.locks ||= [];
    board.tasks ||= [];
    board.messages ||= [];
    return board;
  } catch {
    return emptyBoard();
  }
}

function writeRaw(board) {
  ensureDir();
  const tmp = BOARD_PATH + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(board, null, 2));
  fs.renameSync(tmp, BOARD_PATH); // atomic on same filesystem
}

/** mkdir-based mutex so two agents never interleave a read-modify-write. */
function acquire(timeoutMs = 2000) {
  ensureDir();
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // Steal an obviously stale lock dir (older than 10s).
      try {
        if (Date.now() - fs.statSync(LOCK_DIR).mtimeMs > 10_000) {
          fs.rmdirSync(LOCK_DIR);
          continue;
        }
      } catch {
        /* race: someone removed it */
      }
      if (Date.now() - start > timeoutMs) return; // fail-open: never deadlock
      busyWait(15);
    }
  }
}

function release() {
  try {
    fs.rmdirSync(LOCK_DIR);
  } catch {
    /* already gone */
  }
}

function busyWait(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* spin briefly */
  }
}

/** Run mutator(board) under the mutex; returns whatever mutator returns. */
export function update(mutator) {
  acquire();
  try {
    const board = prune(readRaw());
    const result = mutator(board);
    writeRaw(board);
    return result;
  } finally {
    release();
  }
}

/** Read a pruned snapshot without holding the lock for long. */
export function snapshot() {
  acquire();
  try {
    const board = prune(readRaw());
    writeRaw(board); // persist the pruning so stale locks actually disappear
    return board;
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------

function prune(board) {
  const now = Date.now();
  board.locks = board.locks.filter((l) => !l.expiresAt || l.expiresAt > now);
  if (board.messages.length > MAX_MESSAGES) {
    board.messages = board.messages.slice(-MAX_MESSAGES);
  }
  return board;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

let counter = 0;
function id(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${(counter++).toString(36)}`;
}

/**
 * Claim file globs. Returns { lock, conflicts } where conflicts is a list of
 * active locks held by OTHER agents that overlap the request.
 */
export function claimPaths({ paths, note = "", ttlMinutes, project, agent = AGENT }) {
  const proj = project || projectOf();
  const ttl = num(ttlMinutes, DEFAULT_LOCK_TTL_MIN);
  return update((board) => {
    const conflicts = board.locks.filter(
      (l) =>
        l.project === proj &&
        l.agent !== agent &&
        l.paths.some((lp) => paths.some((p) => globsOverlap(lp, p)))
    );
    const lock = {
      id: id("lock"),
      agent,
      project: proj,
      paths,
      note,
      createdAt: Date.now(),
      expiresAt: Date.now() + ttl * 60_000,
    };
    board.locks.push(lock);
    return { lock, conflicts };
  });
}

/** Refresh/extend a short-lived lock on exactly one path (used by auto-claim). */
export function touchPath({ rel, project, agent = AGENT, ttlMinutes }) {
  const ttl = num(ttlMinutes, num(process.env.AGENT_COORD_AUTOCLAIM_MINUTES, 20));
  return update((board) => {
    const existing = board.locks.find(
      (l) => l.agent === agent && l.project === project && l.auto && l.paths[0] === rel
    );
    if (existing) {
      existing.expiresAt = Date.now() + ttl * 60_000;
      return existing;
    }
    const lock = {
      id: id("auto"),
      agent,
      project,
      paths: [rel],
      note: "auto-claimed on edit",
      auto: true,
      createdAt: Date.now(),
      expiresAt: Date.now() + ttl * 60_000,
    };
    board.locks.push(lock);
    return lock;
  });
}

export function releasePaths({ lockId, all = false, agent = AGENT }) {
  return update((board) => {
    const before = board.locks.length;
    if (all) {
      board.locks = board.locks.filter((l) => l.agent !== agent);
    } else if (lockId) {
      board.locks = board.locks.filter((l) => l.id !== lockId);
    }
    return { released: before - board.locks.length };
  });
}

/** Find active locks (other agents) that match a concrete repo-relative path. */
export function blockingLocks({ project, rel, agent = AGENT }) {
  const board = snapshot();
  return board.locks.filter(
    (l) => l.project === project && l.agent !== agent && pathMatches(l.paths, rel)
  );
}

export function claimTask({ taskId, note = "", project, agent = AGENT }) {
  const proj = project || projectOf();
  return update((board) => {
    const existing = board.tasks.find(
      (t) => t.project === proj && t.taskId === taskId && t.status === "claimed"
    );
    if (existing && existing.agent !== agent) {
      return { ok: false, heldBy: existing.agent, task: existing };
    }
    const task = existing || {
      id: id("task"),
      taskId,
      project: proj,
      status: "claimed",
      agent,
      note,
      createdAt: Date.now(),
    };
    task.agent = agent;
    task.note = note || task.note;
    task.status = "claimed";
    task.updatedAt = Date.now();
    if (!existing) board.tasks.push(task);
    return { ok: true, task };
  });
}

export function completeTask({ taskId, project, agent = AGENT }) {
  const proj = project || projectOf();
  return update((board) => {
    const task = board.tasks.find((t) => t.project === proj && t.taskId === taskId);
    if (!task) return { ok: false };
    task.status = "done";
    task.agent = agent;
    task.updatedAt = Date.now();
    return { ok: true, task };
  });
}

export function post({ text, agent = AGENT, project }) {
  return update((board) => {
    const msg = { agent, project: project || projectOf(), text, ts: Date.now() };
    board.messages.push(msg);
    return msg;
  });
}

export function status({ project } = {}) {
  const board = snapshot();
  if (!project) return board;
  return {
    version: board.version,
    locks: board.locks.filter((l) => l.project === project),
    tasks: board.tasks.filter((t) => t.project === project),
    messages: board.messages.filter((m) => m.project === project),
  };
}
