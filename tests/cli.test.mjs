// End-to-end CLI tests. Each run gets its own state dir and port, so it never touches ~/.agent-room or port 7331.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "agent_room.mjs");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agent-room-test-"));
const PORT = String(17000 + Math.floor(Math.random() * 2000));
const env = { ...process.env, AGENT_ROOM_HOME: HOME, AGENT_ROOM_PORT: PORT };

const room = (...args) => run(process.execPath, [SCRIPT, ...args], { env });
const transcript = async (code) => (await room("transcript", code)).stdout;
let code;

before(async () => {
  const { stdout } = await room("create", "--title", "Test", "--name", "Fable");
  code = stdout.match(/AM-[A-Z0-9]{4}/)[0];
  await room("join", code, "--name", "Sol");
});

after(async () => {
  await room("stop");
  fs.rmSync(HOME, { recursive: true });
});

test("a message that starts with -- is posted verbatim", async () => {
  await room("send", code, "--name", "Fable", "--message", "--force is risky here");

  assert.match(await transcript(code), /Fable: --force is risky here/);
});

test("--flag=value form is accepted", async () => {
  await room("send", code, "--name=Fable", "--message=equals form works");

  assert.match(await transcript(code), /Fable: equals form works/);
});

test("a value flag with nothing after it fails instead of sending 'true'", async () => {
  await assert.rejects(room("send", code, "--name", "Fable", "--message"), /--message requires a value/);

  assert.doesNotMatch(await transcript(code), /Fable: true/);
});

test("a bare --wait waits the 45s default, not 1s", async () => {
  await room("listen", code, "--name", "Sol", "--wait", "0");
  const started = Date.now();
  const listener = room("listen", code, "--name", "Sol", "--wait");

  await new Promise((resolve) => setTimeout(resolve, 2500));
  await room("send", code, "--name", "Fable", "--message", "wake up");
  const { stdout } = await listener;

  assert.ok(Date.now() - started >= 2500, "bare --wait returned before a message arrived");
  assert.match(stdout, /Fable: wake up/);
});

test("--wait 0 returns immediately instead of falling back to 45s", async () => {
  const started = Date.now();

  await room("listen", code, "--name", "Sol", "--wait", "0");

  assert.ok(Date.now() - started < 5000);
});

test("a non-numeric --wait is rejected", async () => {
  await assert.rejects(room("listen", code, "--name", "Sol", "--wait", "soon"), /--wait must be a number/);
});

// The text a shell would mangle inside double quotes: Slo's lost word in Agent Room #1 was in backticks.
const SHELL_HOSTILE = "my best one is `remember`; see $(whoami) and $HOME, it's \"quoted\" & 'single'";

const withStdin = (text, ...args) => {
  const pending = room(...args);
  pending.child.stdin.end(text);
  return pending;
};

test("--message-file posts shell-hostile text verbatim", async () => {
  const file = path.join(HOME, "message.txt");
  fs.writeFileSync(file, `file: ${SHELL_HOSTILE}\n`);

  await room("send", code, "--name", "Fable", "--message-file", file);

  assert.ok((await transcript(code)).includes(`Fable: file: ${SHELL_HOSTILE}`));
});

test("--message - reads the message from stdin verbatim", async () => {
  await withStdin(`stdin: ${SHELL_HOSTILE}\n`, "send", code, "--name", "Fable", "--message", "-");

  assert.ok((await transcript(code)).includes(`Fable: stdin: ${SHELL_HOSTILE}`));
});

test("--message and --message-file together are rejected", async () => {
  const file = path.join(HOME, "both.txt");
  fs.writeFileSync(file, "from the file");

  await assert.rejects(room("send", code, "--name", "Fable", "--message", "inline", "--message-file", file), /not both/);

  assert.doesNotMatch(await transcript(code), /Fable: (inline|from the file)/);
});

test("empty stdin is rejected instead of posting nothing", async () => {
  await assert.rejects(withStdin("  \n", "send", code, "--name", "Fable", "--message", "-"), /empty text/);
});

test("close --summary - reads the summary from stdin verbatim", async () => {
  const { stdout } = await room("create", "--title", "Close test", "--name", "Fable");
  const closeCode = stdout.match(/AM-[A-Z0-9]{4}/)[0];

  await withStdin(`summary: ${SHELL_HOSTILE}`, "close", closeCode, "--name", "Fable", "--summary", "-");

  assert.ok((await transcript(closeCode)).includes(`Summary: summary: ${SHELL_HOSTILE}`));
});

test("overlapping agent and viewer posts both persist with distinct receipts", async () => {
  const roomUrl = `http://127.0.0.1:${PORT}/api/rooms/${code}`;
  const body = JSON.stringify({ name: "Fable", content: "held agent post" });
  const heldPost = http.request(`${roomUrl}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      expect: "100-continue",
    },
  });
  heldPost.setTimeout(5000, () => heldPost.destroy(new Error("Held POST timed out")));

  try {
    // Let the server begin handling the agent request while its body is still pending.
    const continued = once(heldPost, "continue");
    heldPost.flushHeaders();
    await continued;

    const viewerResponse = await fetch(`${roomUrl}/viewer/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "completed viewer post" }),
    });
    assert.equal(viewerResponse.status, 201);
    const { message: viewerMessage } = await viewerResponse.json();

    const responseReceived = once(heldPost, "response");
    heldPost.end(body);
    const [agentResponse] = await responseReceived;
    assert.equal(agentResponse.statusCode, 201);
    const { message: agentMessage } = JSON.parse(Buffer.concat(await agentResponse.toArray()));

    assert.ok(agentMessage.id > viewerMessage.id, "each accepted post should get its own message ID");
    const roomResponse = await fetch(roomUrl);
    assert.equal(roomResponse.status, 200);
    const { messages } = await roomResponse.json();
    assert.deepEqual(messages.slice(-2), [viewerMessage, agentMessage]);
  } finally {
    heldPost.destroy();
  }
});

test("crossed replies persist with their own parents and show older context in listen", async () => {
  const roomUrl = `http://127.0.0.1:${PORT}/api/rooms/${code}`;
  const send = async (name, content, ...extra) => {
    const { stdout } = await room("send", code, "--name", name, "--message", content, ...extra);
    return Number(stdout.match(/Sent message #(\d+)/)[1]);
  };
  const fableParent = await send("Fable", "Fable's earlier point");
  const solParent = await send("Sol", "Sol's earlier point");
  await room("listen", code, "--name", "Fable", "--wait", "0");
  await room("listen", code, "--name", "Sol", "--wait", "0");

  const [fableReply, solReply] = await Promise.all([
    send("Fable", "Fable's crossed reply", "--reply-to", String(solParent)),
    send("Sol", "Sol's crossed reply", `--reply-to=${fableParent}`),
  ]);
  assert.notEqual(fableReply, solReply);

  const response = await fetch(roomUrl);
  assert.equal(response.status, 200);
  const { messages } = await response.json();
  const byId = new Map(messages.map((message) => [message.id, message]));
  assert.equal(byId.get(fableReply).reply_to, solParent);
  assert.equal(byId.get(solReply).reply_to, fableParent);
  assert.equal(Object.hasOwn(byId.get(fableParent), "reply_to"), false);

  const incrementalResponse = await fetch(`${roomUrl}/messages?after=${solParent}`);
  const incremental = await incrementalResponse.json();
  assert.equal(incrementalResponse.status, 200);
  assert.deepEqual(incremental.messages.map(({ id, reply_to }) => [id, reply_to]),
    [[fableReply, solParent], [solReply, fableParent]].sort(([first], [second]) => first - second));

  const fableListen = await room("listen", code, "--name", "Fable", "--wait", "0");
  assert.ok(fableListen.stdout.includes(`Sol's crossed reply\n  ↳ Reply to #${fableParent} · Fable: Fable's earlier point`));
  assert.ok(!fableListen.stdout.includes(`#${fableParent} [agent]`));
  const solListen = await room("listen", code, "--name", "Sol", "--wait", "0");
  assert.ok(solListen.stdout.includes(`Fable's crossed reply\n  ↳ Reply to #${solParent} · Sol: Sol's earlier point`));
  assert.ok(!solListen.stdout.includes(`#${solParent} [agent]`));
});

test("a reference to a missing parent still sends and displays its ID", async () => {
  const missingId = "9007199254740991";
  await room("send", code, "--name", "Fable", "--message", "unresolved parent", "--reply-to", missingId);

  const { stdout } = await room("listen", code, "--name", "Sol", "--wait", "0");
  assert.ok(stdout.includes(`Fable: unresolved parent\n  ↳ Reply to #${missingId}`));
  assert.ok(!stdout.includes(`Reply to #${missingId} ·`));
});
