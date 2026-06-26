#!/usr/bin/env node
// smoke.mjs — dependency-free sanity checks for the board + MCP server.
// Runs against a throwaway board dir so it never touches your real one.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(join(tmpdir(), "agent-coord-test-"));
process.env.AGENT_COORD_DIR = DIR;
process.env.AGENT_COORD_PROJECT = "demo";

let passed = 0;
const ok = (m) => {
  passed++;
  console.log("  ✓", m);
};

// --- board unit checks (run as "claude") ---
process.env.AGENT_COORD_AGENT = "claude";
const board = await import("../src/board.mjs");

assert.equal(board.projectOf(), "demo");
ok("project override respected");

const c1 = board.claimPaths({ paths: ["src/cart/**"], note: "totals engine" });
assert.equal(c1.conflicts.length, 0);
ok("first claim has no conflicts");

assert.deepEqual(
  board.blockingLocks({ project: "demo", rel: "src/cart/totals.ts", agent: "codex" }).length,
  1
);
ok("a different agent is blocked by the lock");

assert.equal(
  board.blockingLocks({ project: "demo", rel: "src/cart/totals.ts", agent: "claude" }).length,
  0
);
ok("the lock owner is not blocked by its own lock");

const c2 = board.claimPaths({ paths: ["src/cart/promo.ts"], agent: "codex" });
assert.equal(c2.conflicts.length, 1, "codex should see claude's overlapping lock");
ok("claim-time conflict detected across agents");

const t1 = board.claimTask({ taskId: "SP-3", agent: "claude" });
assert.equal(t1.ok, true);
const t2 = board.claimTask({ taskId: "SP-3", agent: "codex" });
assert.equal(t2.ok, false);
assert.equal(t2.heldBy, "claude");
ok("task claim is exclusive across agents");

board.touchPath({ rel: "src/x.ts", project: "demo", agent: "claude" });
board.touchPath({ rel: "src/x.ts", project: "demo", agent: "claude" });
const snap = board.snapshot();
assert.equal(snap.locks.filter((l) => l.auto && l.paths[0] === "src/x.ts").length, 1);
ok("auto-claim refreshes a single lock, no duplicates");

// --- MCP server end-to-end over stdio ---
const serverPath = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const srv = spawn("node", [serverPath], {
  env: { ...process.env, AGENT_COORD_AGENT: "codex" },
  stdio: ["pipe", "pipe", "inherit"],
});

const responses = [];
let buf = "";
srv.stdout.on("data", (d) => {
  buf += d.toString();
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) responses.push(JSON.parse(line));
  }
});

const rpc = (msg) => srv.stdin.write(JSON.stringify(msg) + "\n");
const waitFor = (id) =>
  new Promise((res) => {
    const iv = setInterval(() => {
      const found = responses.find((r) => r.id === id);
      if (found) {
        clearInterval(iv);
        res(found);
      }
    }, 10);
  });

rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
const init = await waitFor(1);
assert.equal(init.result.serverInfo.name, "agent-coord");
ok("MCP initialize handshake works");

rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const list = await waitFor(2);
assert.ok(list.result.tools.find((t) => t.name === "coord_status"));
assert.ok(list.result.tools.length >= 7);
ok(`tools/list returns ${list.result.tools.length} tools`);

rpc({
  jsonrpc: "2.0",
  id: 3,
  method: "tools/call",
  params: { name: "coord_claim_paths", arguments: { paths: ["src/cart/promo.ts"] } },
});
const call = await waitFor(3);
assert.match(call.result.content[0].text, /CONFLICT/);
ok("tools/call surfaces cross-agent conflict to the model");

srv.kill();
console.log(`\nAll ${passed} checks passed. (temp board: ${DIR})`);
