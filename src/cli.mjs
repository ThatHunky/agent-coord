#!/usr/bin/env node
// cli.mjs — human-facing view/control of the coordination board.
//
// Usage:
//   agent-coord status [project]     show the board (default: current repo)
//   agent-coord watch  [project]     live-refresh the board every 2s
//   agent-coord post  "<message>"    broadcast a message (AGENT_COORD_AGENT=you)
//   agent-coord locks                list every lock across all projects
//   agent-coord clear                drop ALL of this agent's locks
//   agent-coord where                print the board file path

import * as board from "./board.mjs";

const [cmd, ...rest] = process.argv.slice(2);

function printStatus(project) {
  const proj = project || board.projectOf();
  const b = board.status({ project: proj });
  const now = Date.now();
  console.log(`# agent-coord — project "${proj}"  (${board.BOARD_PATH})\n`);

  console.log("Locks:");
  if (!b.locks.length) console.log("  (none)");
  for (const l of b.locks) {
    console.log(
      `  [${l.agent}] ${l.paths.join(", ")}${l.note ? ` — ${l.note}` : ""}` +
        `  ·  expires ${Math.round((l.expiresAt - now) / 60000)}m`
    );
  }

  console.log("\nTasks:");
  const tasks = b.tasks.filter((t) => t.status !== "done");
  if (!tasks.length) console.log("  (none)");
  for (const t of tasks) console.log(`  [${t.agent}] ${t.taskId} — ${t.status}`);

  console.log("\nMessages:");
  const msgs = b.messages.slice(-10);
  if (!msgs.length) console.log("  (none)");
  for (const m of msgs) {
    console.log(`  [${m.agent}] ${m.text}  (${Math.round((now - m.ts) / 60000)}m ago)`);
  }
}

switch (cmd) {
  case "status":
    printStatus(rest[0]);
    break;

  case "watch": {
    const render = () => {
      process.stdout.write("\x1b[2J\x1b[H"); // clear screen
      printStatus(rest[0]);
      console.log("\n(watching — Ctrl-C to stop)");
    };
    render();
    setInterval(render, 2000);
    break;
  }

  case "post":
    if (!rest.length) {
      console.error('usage: agent-coord post "<message>"');
      process.exit(1);
    }
    board.post({ text: rest.join(" ") });
    console.log("posted.");
    break;

  case "locks": {
    const b = board.snapshot();
    if (!b.locks.length) console.log("(no locks)");
    for (const l of b.locks) {
      console.log(`${l.project}  [${l.agent}]  ${l.paths.join(", ")}  (id ${l.id})`);
    }
    break;
  }

  case "clear": {
    const { released } = board.releasePaths({ all: true });
    console.log(`released ${released} lock(s) held by "${board.AGENT}".`);
    break;
  }

  case "where":
    console.log(board.BOARD_PATH);
    break;

  default:
    console.log(
      [
        "agent-coord — shared coordination board for multiple coding agents",
        "",
        "  agent-coord status [project]   show the board",
        "  agent-coord watch  [project]   live view (refreshes every 2s)",
        '  agent-coord post  "<message>"  broadcast a message',
        "  agent-coord locks              list locks across all projects",
        "  agent-coord clear              drop all of this agent's locks",
        "  agent-coord where              print board file path",
        "",
        `agent identity : ${board.AGENT}   (set AGENT_COORD_AGENT)`,
        `board file     : ${board.BOARD_PATH}`,
      ].join("\n")
    );
}
