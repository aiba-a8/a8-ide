"""Verify model switching in one CLI terminal using local providers.

Pass the client name and CLI executable. Requires Swift, Node.js, and loopback access.
An optional third argument selects the API protocol.
"""
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time

MACOS = Path(__file__).resolve().parents[1]

ROUTER = """
import Foundation

let args = CommandLine.arguments
let client = args[1]
let wire = ModelProtocol(rawValue: args[5])!
func target(_ port: String, _ modelID: String, _ key: String, bearer: Bool) -> CodexModelRouter.Target {
    let model = IDEModel(id: modelID, name: modelID, modelID: modelID,
                         context: 128_000, output: 8192, revision: "revision")
    let provider = IDEModelProvider(id: port, name: port, baseURL: "http://127.0.0.1:" + port + "/v1",
                                    wire: wire, bearer: bearer, hasKey: true, revision: "revision", models: [model])
    return CodexModelRouter.Target(provider: provider, model: model, key: key)
}
let first = target(args[3], client == "claude" ? "claude-sonnet-4-6" : "kimi-k2.6", "key-a", bearer: false)
let second = target(args[4], "second-provider-model", "key-b", bearer: true)
let router = try CodexModelRouter(target: first)
let launch = try ModelCLILaunch.routed(client: client, executable: args[2], router: router, target: first)
let info = try JSONSerialization.data(withJSONObject: [
    "executable": launch.executable, "args": launch.arguments, "env": launch.environment, "unset": launch.unset
])
print(String(decoding: info, as: UTF8.self))
fflush(stdout)
while readLine() != nil {
    do {
        try router.select(second)
        print("selected")
    } catch {
        print(error.localizedDescription)
    }
    fflush(stdout)
}
router.stop()
"""

# Use the same xterm renderer and composer check as the workbench on real CLI output.
CHECK_COMPOSER = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const { Terminal } = require(process.argv[1]);
const term = new Terminal({ cols: Number(process.argv[4]), rows: 35, allowProposedApi: true });
const html = fs.readFileSync(process.argv[2], 'utf8');
const src = html.slice(html.indexOf('function canSelectCLIModel('), html.indexOf('function tryRequestedModelSwitch('));
term.write(fs.readFileSync(0), () => {
  const check = vm.runInNewContext(src + '\ncanSelectCLIModel', { busy: {}, cliTerminal: () => ({ term }) });
  if (!check({ cli: process.argv[3], started: true, programStatus: 'idle' })) {
    if (process.argv[5]) {
      const buffer = term.buffer.active;
      const row = buffer.baseY + buffer.cursorY;
      console.error(buffer.cursorX, [-1, 0, 1].map(offset =>
        buffer.getLine(row + offset)?.translateToString(true)));
    }
    process.exitCode = 1;
  }
});
"""


def serve(label, recorded):
    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            recorded.append((label, self.path, self.headers, request))
            if self.path.startswith("/v1/messages/count_tokens"):
                body = b'{"input_tokens": 100}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            model = request["model"]
            usage = {"input_tokens": 100, "output_tokens": 3}
            if self.path.startswith("/v1/messages"):
                def event(kind, **fields):
                    data = json.dumps({"type": kind, **fields})
                    self.wfile.write(f"event: {kind}\ndata: {data}\n\n".encode())

                event("message_start", message={"id": "msg_" + label, "type": "message", "role": "assistant",
                      "model": model, "content": [], "usage": usage})
                event("content_block_start", index=0, content_block={"type": "text", "text": ""})
                event("content_block_delta", index=0, delta={"type": "text_delta", "text": "reply-" + label})
                event("content_block_stop", index=0)
                event("message_delta", delta={"stop_reason": "end_turn"}, usage=usage)
                event("message_stop")
            elif self.path == "/v1/responses":
                output = {"id": "msg_" + label, "type": "message", "role": "assistant", "status": "completed",
                          "content": [{"type": "output_text", "text": "reply-" + label, "annotations": []}]}
                response = {"id": "resp_" + label, "object": "response", "created_at": 1,
                            "status": "completed", "model": model, "output": [output],
                            "usage": {**usage, "total_tokens": 103, "input_tokens_details": {"cached_tokens": 0},
                                      "output_tokens_details": {"reasoning_tokens": 0}}}
                events = [
                    ("response.created", {"response": dict(response, status="in_progress", output=[])}),
                    ("response.output_item.added", {"output_index": 0, "item": dict(output, status="in_progress", content=[])}),
                    ("response.output_text.delta", {"output_index": 0, "content_index": 0, "item_id": output["id"],
                                                    "delta": "reply-" + label}),
                    ("response.output_item.done", {"output_index": 0, "item": output}),
                    ("response.completed", {"response": response}),
                ]
                for index, (kind, fields) in enumerate(events):
                    self.wfile.write(f"event: {kind}\ndata: {json.dumps(dict(fields, type=kind, sequence_number=index))}\n\n".encode())
            else:
                def chunk(delta, finish, **fields):
                    data = {"id": "chatcmpl-" + label, "object": "chat.completion.chunk", "created": 1, "model": model,
                            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}], **fields}
                    self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())

                chunk({"role": "assistant", "content": "reply-" + label}, None)
                chunk({}, "stop", usage={"prompt_tokens": 100, "completion_tokens": 3, "total_tokens": 103})
                self.wfile.write(b"data: [DONE]\n\n")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def verify(client, executable, wire, columns):
    recorded = []
    with tempfile.TemporaryDirectory(prefix="a8-terminal-route-") as folder, serve("a", recorded) as a, serve("b", recorded) as b:
        root = Path(folder).resolve()
        source = root / "main.swift"
        source.write_text(ROUTER)
        sources = ["CodexModelRouter", "ModelCLILaunch", "ModelSettings", "CLIPluginManager",
                   "ProviderCredentialStore", "A8AccountAuth", "ProviderModelCatalog"]
        tool = root / "router"
        subprocess.run(["swiftc", *(str(MACOS / (name + ".swift")) for name in sources), str(source), "-o", str(tool)], check=True)
        router = subprocess.Popen([str(tool), client, executable, str(a.server_port), str(b.server_port), wire], text=True,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  env={**os.environ, "TMPDIR": str(root)})
        terminal = None
        master = None
        try:
            launch = json.loads(router.stdout.readline())
            env = {key: value for key, value in os.environ.items() if key not in launch["unset"]}
            env.update(launch["env"])
            env.update(HOME=str(root), XDG_CONFIG_HOME=str(root / "config"), XDG_DATA_HOME=str(root / "data"),
                       TERM="xterm-256color", COLORTERM="truecolor", DISABLE_TELEMETRY="1",
                       CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", NO_PROXY="127.0.0.1", no_proxy="127.0.0.1",
                       KIMI_CODE_HOME=str(root / ".kimi-code"))
            if client == "claude":
                (root / ".claude.json").write_text(json.dumps({"hasCompletedOnboarding": True}))
            elif client == "kimi":
                (root / ".kimi-code").mkdir()
                (root / ".kimi-code" / "tui.toml").write_text("disable_paste_burst = true\n")
            master, slave = pty.openpty()
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 35, columns, 0, 0))
            try:
                terminal = subprocess.Popen([launch["executable"], *launch["args"]], cwd=root, env=env,
                                            stdin=slave, stdout=slave, stderr=slave)
            finally:
                os.close(slave)
            screen = bytearray()
            composer = ["node", "-e", CHECK_COMPOSER, str(MACOS / "vendor/xterm.js"),
                        str(MACOS / "index.html"), client, str(columns)]
            app = {"claude": b"claude-code", "kimi": b"kimi-code", "qwen": b"qwen-code"}[client]
            idle = b"7501;state=idle:app=" + app
            trust_sent = False

            def wait_for(marker, since=0, idle_after=False):
                nonlocal trust_sent
                deadline = time.monotonic() + 35
                while time.monotonic() < deadline and terminal.poll() is None:
                    if not select.select([master], [], [], 0.1)[0]:
                        recent = screen[since:]
                        statuses = re.findall(rb"7501;state=([a-z]+):app=" + app + rb"(?=[:\x07\x1b])", recent)
                        if marker in recent and (not idle_after or statuses[-1:] in ([b"idle"], [b"done"])):
                            if subprocess.run(composer, input=screen).returncode == 0:
                                return
                        continue
                    screen.extend(chunk := os.read(master, 65_536))
                    if b"7501;?" in chunk:
                        os.write(master, b"\x1b]7501;?\x1b\\")
                    if b"\x1b[c" in chunk:
                        os.write(master, b"\x1b[?1;2c")
                    if b"\x1b[6n" in chunk:
                        os.write(master, b"\x1b[1;1R")
                    if not trust_sent:
                        if b"[2GAccessing" in screen and b"confirm" in screen and b"7501;?" in screen:
                            time.sleep(0.3)
                            os.write(master, b"\x1b[B")
                            time.sleep(0.2)
                            os.write(master, b"\r")
                            trust_sent = True
                        elif b"Trust and continue" in screen:
                            os.write(master, b"\r")
                            trust_sent = True
                subprocess.run([*composer, "debug"], input=screen, check=False)
                raise AssertionError((marker, screen[-4500:].decode(errors="replace")))

            wait_for(b"No session yet" if client == "kimi" else idle, idle_after=client == "kimi")

            def ask(text, reply):
                offset = len(screen)
                os.write(master, b"\x1b[200~" + text + b"\x1b[201~")
                time.sleep(0.5)
                os.write(master, b"\r")
                wait_for(reply, offset, idle_after=True)

            ask(b"first-turn-context", b"reply-a")
            router.stdin.write("switch\n")
            router.stdin.flush()
            assert router.stdout.readline().strip() == "selected"
            ask(b"second-turn-context", b"reply-b")
            assert terminal.poll() is None
            path = {"anthropic": "/v1/messages", "chat": "/v1/chat/completions", "responses": "/v1/responses"}[wire]
            history_key = "input" if wire == "responses" else "messages"
            turns = [(label, headers, payload) for label, request_path, headers, payload in recorded
                     if request_path.split("?")[0] == path and payload.get("stream")]
            first = next((headers, payload) for label, headers, payload in turns if label == "a" and
                         "first-turn-context" in json.dumps(payload[history_key]))
            second = next(((headers, payload) for label, headers, payload in turns if label == "b" and
                           all(marker in json.dumps(payload[history_key]) for marker in
                               ("first-turn-context", "reply-a", "second-turn-context"))), None)
            assert second is not None, [(label, payload["model"],
                                         [marker for marker in ("first-turn-context", "reply-a", "second-turn-context")
                                          if marker in json.dumps(payload[history_key])])
                                        for label, _, payload in turns]
            first_headers, first_payload = first
            second_headers, second_payload = second
            assert (first_headers.get("x-api-key") if wire == "anthropic" else first_headers.get("Authorization")) == (
                "key-a" if wire == "anthropic" else "Bearer key-a")
            assert second_headers.get("Authorization") == "Bearer key-b" and second_headers.get("x-api-key") is None
            assert second_payload["model"] == "second-provider-model"
            history = json.dumps(second_payload[history_key])
            assert "first-turn-context" in history and "reply-a" in history
            if client == "claude":
                assert first_payload["metadata"]["user_id"] == second_payload["metadata"]["user_id"]
            print(client + " used the second provider with the original conversation history.")
        finally:
            if terminal is not None:
                terminal.kill()
                terminal.wait(timeout=5)
            if master is not None:
                os.close(master)
            router.stdin.close()
            router.wait(timeout=5)


if __name__ == "__main__":
    client, executable, *options = sys.argv[1:]
    wire = options[0] if options else "anthropic" if client == "claude" else "chat"
    verify(client, executable, wire, int(options[1]) if len(options) > 1 else 100)
