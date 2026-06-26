#!/usr/bin/env node
// server.mjs — a zero-dependency MCP server exposing the coordination board.
//
// MCP's stdio transport is newline-delimited JSON-RPC 2.0: one complete JSON
// message per line on stdin/stdout. We implement just enough of it (initialize,
// tools/list, tools/call, ping) by hand so this needs no SDK and no install.
//
// IMPORTANT: stdout is the protocol channel. All human/debug logging goes to
// stderr only.

import readline from "node:readline";
import * as board from "./board.mjs";

const SERVER_INFO = { name: "agent-coord", version: "0.1.0" };
const DEFAULT_PROTOCOL = "2024-11-05";

function log(...a) {
  process.stderr.write("[agent-coord] " + a.join(" ") + "\n");
}

// --- Tool definitions ------------------------------------------------------

const TOOLS = [
  {
    name: "coord_status",
    description:
      "Show the shared coordination board: active file locks, task claims, and " +
      "recent status messages from every agent. Call this FIRST, before starting " +
      "work, to see what the other agent is already doing.",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Filter to one project id. Omit to use the current repo.",
        },
      },
    },
    handler: (args) => {
      const proj = args.project || board.projectOf();
      const b = board.status({ project: proj });
      return renderStatus(proj, b);
    },
  },
  {
    name: "coord_claim_paths",
    description:
      "Reserve files/globs you are about to edit so the other agent stays clear. " +
      "Paths are REPO-RELATIVE globs (e.g. 'src/services/cart.ts', 'src/cart/**'). " +
      "Returns any conflicting locks held by other agents — if there are conflicts, " +
      "coordinate before editing.",
    inputSchema: {
      type: "object",
      required: ["paths"],
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Repo-relative path globs to reserve.",
        },
        note: { type: "string", description: "What you're doing (shown to others)." },
        ttlMinutes: { type: "number", description: "Auto-expiry. Default 120." },
        project: { type: "string", description: "Project id. Defaults to current repo." },
      },
    },
    handler: (args) => {
      const { lock, conflicts } = board.claimPaths(args);
      let out = `Claimed lock ${lock.id} on: ${lock.paths.join(", ")} (expires in ~${
        Math.round((lock.expiresAt - Date.now()) / 60000)
      } min).`;
      if (conflicts.length) {
        out +=
          `\n\n⚠️ CONFLICT — these paths are already held by another agent:\n` +
          conflicts
            .map((c) => `  • ${c.agent}: ${c.paths.join(", ")}${c.note ? ` — ${c.note}` : ""}`)
            .join("\n") +
          `\nCoordinate before editing (post a message with coord_post or pick different files).`;
      }
      return out;
    },
  },
  {
    name: "coord_release_paths",
    description: "Release a file lock you hold (by lockId), or all of yours (all:true).",
    inputSchema: {
      type: "object",
      properties: {
        lockId: { type: "string" },
        all: { type: "boolean", description: "Release every lock held by this agent." },
      },
    },
    handler: (args) => {
      const { released } = board.releasePaths(args);
      return `Released ${released} lock(s).`;
    },
  },
  {
    name: "coord_claim_task",
    description:
      "Claim a unit of work (e.g. a plan or task id like 'SP-3' or '#42') so the " +
      "other agent picks something else. Fails if another agent already holds it.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string", description: "Identifier of the task/plan." },
        note: { type: "string" },
        project: { type: "string" },
      },
    },
    handler: (args) => {
      const r = board.claimTask(args);
      if (!r.ok) {
        return `❌ Cannot claim ${args.taskId}: already claimed by "${r.heldBy}". Pick another task or coordinate.`;
      }
      return `✅ Claimed task ${args.taskId}.`;
    },
  },
  {
    name: "coord_complete_task",
    description: "Mark a task you claimed as done, freeing it on the board.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        project: { type: "string" },
      },
    },
    handler: (args) => {
      const r = board.completeTask(args);
      return r.ok ? `✅ Marked ${args.taskId} done.` : `No such task ${args.taskId}.`;
    },
  },
  {
    name: "coord_post",
    description:
      "Broadcast a short status message to the other agent(s) — what you're starting, " +
      "finishing, or warning about. Visible via coord_status.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string" } },
    },
    handler: (args) => {
      board.post(args);
      return "Posted.";
    },
  },
  {
    name: "coord_whoami",
    description: "Show this agent's identity, board location, and current project.",
    inputSchema: { type: "object", properties: {} },
    handler: () =>
      `agent: ${board.AGENT}\nproject: ${board.projectOf()}\nboard: ${board.BOARD_PATH}`,
  },
];

function renderStatus(proj, b) {
  const now = Date.now();
  const fmtAge = (ts) => `${Math.round((now - ts) / 60000)}m ago`;
  const lines = [`Board for project "${proj}" — viewing as agent "${board.AGENT}".`, ""];

  lines.push("Active file locks:");
  if (!b.locks.length) lines.push("  (none)");
  for (const l of b.locks) {
    lines.push(
      `  • [${l.agent}] ${l.paths.join(", ")}${l.note ? ` — ${l.note}` : ""} (expires ${
        Math.round((l.expiresAt - now) / 60000)
      }m)`
    );
  }

  lines.push("", "Tasks:");
  const tasks = b.tasks.filter((t) => t.status !== "done");
  if (!tasks.length) lines.push("  (none claimed)");
  for (const t of tasks) {
    lines.push(`  • [${t.agent}] ${t.taskId} — ${t.status}${t.note ? ` (${t.note})` : ""}`);
  }

  lines.push("", "Recent messages:");
  const msgs = b.messages.slice(-8);
  if (!msgs.length) lines.push("  (none)");
  for (const m of msgs) lines.push(`  • [${m.agent}] ${m.text} (${fmtAge(m.ts)})`);

  return lines.join("\n");
}

// --- JSON-RPC plumbing -----------------------------------------------------

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;

    case "notifications/initialized":
      return; // notification, no response

    case "ping":
      if (isRequest) reply(id, {});
      return;

    case "tools/list":
      reply(id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
      return;

    case "tools/call": {
      const tool = TOOL_MAP.get(params?.name);
      if (!tool) return replyError(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const text = tool.handler(params.arguments || {});
        reply(id, { content: [{ type: "text", text: String(text) }] });
      } catch (e) {
        log("tool error:", e.stack || e.message);
        reply(id, {
          content: [{ type: "text", text: `Error: ${e.message}` }],
          isError: true,
        });
      }
      return;
    }

    default:
      if (isRequest) replyError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    log("bad JSON on stdin:", trimmed.slice(0, 200));
    return;
  }
  try {
    handle(msg);
  } catch (e) {
    log("handler crash:", e.stack || e.message);
  }
});

log(`ready as agent "${board.AGENT}" — board at ${board.BOARD_PATH}`);
