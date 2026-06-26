#!/usr/bin/env node
// guard.mjs — Claude Code PreToolUse hook.
//
// Wired to Edit/Write/MultiEdit/NotebookEdit. Before Claude touches a file it:
//   1. resolves the file's repo-relative path,
//   2. denies the edit if another agent holds a lock matching that path,
//   3. otherwise auto-claims a short-lived lock on the file so the OTHER agent
//      (and `coord_status`) can see Claude is working on it.
//
// Design rule: FAIL OPEN. A coordination bug must never block the user's work,
// so any unexpected error exits 0 (allow). The only thing that ever denies is a
// genuine, fresh lock held by a different agent.
//
// Hook I/O contract: receives the tool-call JSON on stdin; emits a PreToolUse
// permission decision on stdout. Exit 0 always.

import { resolve } from "node:path";
import * as board from "./board.mjs";

const AUTOCLAIM = process.env.AGENT_COORD_AUTOCLAIM !== "0";

function allow() {
  process.exit(0); // no output → normal permission flow continues
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    })
  );
  process.exit(0);
}

function filePathFrom(toolName, input = {}) {
  if (toolName === "NotebookEdit") return input.notebook_path;
  return input.file_path; // Edit, Write, MultiEdit
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) return allow();

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return allow();
  }

  const toolName = payload.tool_name;
  const filePath = filePathFrom(toolName, payload.tool_input);
  if (!filePath) return allow();

  const abs = filePath.startsWith("/")
    ? filePath
    : resolve(payload.cwd || process.cwd(), filePath);

  const { project, rel } = board.locate(abs);

  // 1. Deny on conflict with another agent's lock.
  const blockers = board.blockingLocks({ project, rel });
  if (blockers.length) {
    const who = blockers.map((b) => b.agent).join(", ");
    const notes = blockers
      .map((b) => b.note)
      .filter(Boolean)
      .join("; ");
    return deny(
      `agent-coord: "${rel}" is locked by ${who}${notes ? ` (${notes})` : ""}. ` +
        `Coordinate via coord_status / coord_post, or wait for the lock to release, ` +
        `before editing this file.`
    );
  }

  // 2. Auto-claim so others see we're on it.
  if (AUTOCLAIM) {
    try {
      board.touchPath({ rel, project });
    } catch {
      /* best effort */
    }
  }

  return allow();
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    // If stdin never arrives, don't hang the editor.
    setTimeout(() => resolve(data), 1500);
  });
}

main().catch(() => allow());
