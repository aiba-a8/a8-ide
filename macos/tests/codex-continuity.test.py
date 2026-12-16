"""Run on macOS with Swift, Node.js, Codex and permission to bind a loopback socket."""
import base64
from datetime import datetime, timedelta, timezone
import json
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

MACOS = Path(__file__).resolve().parents[1]
CODEX = shutil.which("codex")
TIMESTAMP = "2026-12-01T09:00:00Z"


def message(role, text):
    return {
        "type": "message",
        "role": role,
        "content": [{"type": "input_text" if role == "user" else "output_text", "text": text}],
    }


def event(kind, payload):
    return {"type": kind, "timestamp": TIMESTAMP, "payload": payload}


def fixture(home, project, messages, **metadata_overrides):
    thread = str(uuid.uuid4())
    directory = home / "sessions" / "2026" / "12" / "01"
    directory.mkdir(parents=True, exist_ok=True)
    filename = directory / f"rollout-2026-12-01T09-00-00-{thread}.jsonl"
    metadata = dict(id=thread, timestamp=TIMESTAMP, cwd=str(project), originator="codex_cli_rs",
                    source="cli", cli_version="0.172.0", model_provider="a8ide", history_mode="paginated")
    metadata.update(metadata_overrides)
    first_user = next((record["payload"]["content"][0]["text"] for record in messages
                       if record["type"] == "response_item" and record["payload"].get("role") == "user"), None)
    preview = [event("event_msg", {"type": "user_message", "message": first_user, "images": [],
                                  "local_images": [], "text_elements": []})] if first_user else []
    records = [event("session_meta", metadata), *preview, *messages]
    filename.write_text("".join(json.dumps(line) + "\n" for line in records), encoding="utf-8")
    return thread, filename


def main(live_model_only=False, routed_model_only=False, native_model_only=False):
    if not CODEX:
        raise SystemExit("Codex CLI is required")
    received = []
    routed = []
    title_started = threading.Event()
    release_title = threading.Event()
    secret = "OLD_A8_ENCRYPTED_TEST_RECORD"

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if not native_model_only or self.path.split("?")[0] != "/backend-api/wham/accounts/check":
                self.send_error(404)
                return
            data = json.dumps({"accounts": [{"id": "a8-test-account",
                "workspace_backend_origin": "https://chatgpt.com",
                "account_routing_override": "NO_CONSTRAINT"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            if native_model_only and self.path.split("?")[0] not in ("/backend-api/codex/responses", "/v1/responses"):
                self.send_error(404)
                return
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/v1/responses":
                for index, item in enumerate(request["input"]):
                    if item["type"] == "message" and "id" in item and not item["id"].startswith("msg"):
                        self.send_error(400, f"Invalid input[{index}].id: expected an ID that begins with 'msg'")
                        return
            received.append(request)
            routed.append((self.server.server_port, self.path, self.headers.get("Authorization"), request))
            if native_model_only:
                if self.server.server_port == server.server_port:
                    assert self.headers["ChatGPT-Account-Id"] == "a8-test-account"
                    metadata = json.loads(self.headers.get("x-codex-turn-metadata", "{}"))
                    if metadata.get("thread_source") == "thread_title":
                        title_started.set()
                        if not release_title.wait(30):
                            self.send_error(504)
                            return
                else:
                    assert self.headers.get("ChatGPT-Account-Id") is None
                    assert self.headers.get("x-codex-turn-metadata") is None
                    assert "client_metadata" not in request
                    assert "context" not in request.get("reasoning", {})
                    assert request.get("tools"), "Standard Responses needs top-level tools"
                    assert all(item["type"] != "additional_tools" and
                               "internal_chat_message_metadata_passthrough" not in item for item in request["input"])
                    if title_started.is_set() and not release_title.is_set():
                        release_title.set()
                if self.server.server_port == server.server_port and request["input"] and "SIMULATE-QUOTA" in json.dumps(request["input"][-1]):
                    data = json.dumps({"error": {"type": "usage_limit_reached",
                                                 "message": "Test ChatGPT usage limit"}}).encode()
                    self.send_response(429)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
            output = {
                "id": "msg_a8", "type": "message", "role": "assistant", "status": "completed",
                "content": [{"type": "output_text", "text": "Received.", "annotations": []}],
            }
            response = {
                "id": f"resp_a8_{len(received)}", "object": "response", "created_at": 1796118000,
                "status": "completed", "model": request["model"], "output": [output],
                "usage": {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23},
            }
            events = [
                ("response.created", {"response": dict(response, status="in_progress", output=[])}),
                ("response.output_item.added", {"output_index": 0, "item": dict(output, status="in_progress", content=[])}),
                ("response.output_text.delta", {"item_id": output["id"], "output_index": 0, "content_index": 0,
                                                "delta": "Received."}),
                ("response.output_item.done", {"output_index": 0, "item": output}),
                ("response.completed", {"response": response}),
            ]
            body = "".join(f"event: {name}\ndata: {json.dumps(dict(value, type=name, sequence_number=index))}\n\n"
                           for index, (name, value) in enumerate(events)).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with tempfile.TemporaryDirectory(prefix="a8-continuity-") as folder, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        base = Path(folder).resolve()
        project = base / "project"
        project.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=project, check=True)
        home = base / "codex"
        home.mkdir()
        env = dict(os.environ, CODEX_HOME=str(home))
        (home / "config.toml").write_text(f'''
model_provider = "mock"
model = "gpt-6.2-sol"

[features]
plugins = false

[model_providers.mock]
name = "A8 Continuity Test"
base_url = "http://127.0.0.1:{server.server_port}/v1"
wire_api = "responses"
supports_websockets = false

[projects."{project}"]
trust_level = "trusted"
''', encoding="utf-8")
        login_home = base / "login-codex"
        login_home.mkdir()
        shutil.copy(home / "config.toml", login_home / "config.toml")
        shell_config = base / "zsh"
        shell_config.mkdir()
        (shell_config / ".zprofile").write_text("export CODEX_HOME=" + shlex.quote(str(login_home)) + "\n")
        env["ZDOTDIR"] = str(shell_config)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        if native_model_only or routed_model_only:
            with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as second:
                threading.Thread(target=second.serve_forever, daemon=True).start()
                try:
                    verify_routed_model(project, home, env, routed, server.server_port, second.server_port,
                                        title_started if native_model_only else None)
                finally:
                    release_title.set()
                second.shutdown()
            server.shutdown()
            return
        if live_model_only:
            verify_live_model(project, home, env, received)
            server.shutdown()
            return

        entry = base / "main.swift"
        entry.write_text('''
import Foundation

do {
    let args = CommandLine.arguments
    let project = URL(fileURLWithPath: args[2])
    if args[3] == "footer" {
        let tail = FileHandle.standardInput.readDataToEndOfFile()
        print(CodexConversation.savedThreadID(from: tail)?.uuidString.lowercased() ?? "")
    } else if args[3] == "trace-config" {
        let trace = try CodexConversation.SelectionTrace()
        let settings = [trace.directory.path, trace.logFilter] + trace.arguments
        print(String(decoding: try JSONEncoder().encode(settings), as: UTF8.self))
    } else if args[3] == "trace-thread" {
        let bytes = FileHandle.standardInput.readDataToEndOfFile()
        print(CodexConversation.SelectionTrace.threadID(from: bytes)?.uuidString.lowercased() ?? "")
    } else if args[3] == "list" {
        let history = try CodexConversation.list(executable: args[1], project: project, environment: [:],
                                                preferLoginShell: true)
        precondition(!history.partial)
        for thread in history.threads {
            print(thread.id.uuidString.lowercased(), thread.provider, thread.loginShell)
        }
    } else {
        let source = UUID(uuidString: args[3])!
        let result: CodexConversation.Prepared
        if args.count > 4 {
            result = try CodexConversation.restore(executable: args[1], project: project, source: source,
                                                  config: Array(args.dropFirst(6)), environment: [:],
                                                  sourceUsesLoginShell: args[4] == "login",
                                                  targetUsesLoginShell: args[5] == "login")
        } else {
            result = try CodexConversation.prepare(executable: args[1], project: project, source: source,
                                                  sourceUsesLoginShell: false, targetUsesLoginShell: false)
        }
        print(result.thread.uuidString.lowercased(), result.shortened)
    }
} catch {
    FileHandle.standardError.write(Data(error.localizedDescription.utf8))
    exit(1)
}
''', encoding="utf-8")
        tool = base / "continuity"
        subprocess.run(["swiftc", str(MACOS / "CodexConversation.swift"), str(entry), "-o", str(tool)], check=True)
        def migrate(source):
            run = subprocess.run([str(tool), CODEX, str(project), source], cwd=project, env=env,
                                 capture_output=True, text=True, timeout=40)
            assert run.returncode == 0, run.stderr
            target, shortened = run.stdout.strip().split()
            assert target != source
            return target, shortened == "true"

        def verify(target, previous_text, question, interactive=False, target_env=env, config=()):
            received.clear()

            def user_request():
                for request in received:
                    for item in request.get("input", []):
                        if item.get("type") == "message" and item.get("role") == "user" and any(
                                part.get("text") == question for part in item.get("content", [])):
                            return request
                return None

            if interactive:
                master, slave = pty.openpty()
                fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
                process = subprocess.Popen([CODEX, "resume", "--no-alt-screen", *config, target, question], cwd=project,
                                           env=dict(target_env, TERM="xterm-256color"), stdin=slave, stdout=slave, stderr=slave)
                os.close(slave)
                screen = b""
                sent_exit = False
                try:
                    deadline = time.monotonic() + 18
                    while time.monotonic() < deadline:
                        if not select.select([master], [], [], 0.1)[0]:
                            continue
                        try:
                            part = os.read(master, 8192)
                        except OSError:
                            break
                        if not part:
                            break
                        screen += part
                        for _ in range(part.count(b"\x1b[6n")):
                            os.write(master, b"\x1b[1;1R")
                        if user_request() and b"Received." in screen and not sent_exit:
                            os.write(master, b"\x04")
                            sent_exit = True
                    assert sent_exit and process.wait(timeout=5) == 0, (len(received), sent_exit, screen[-3000:])
                    assert footer_id(screen) == target, screen[-1600:]
                finally:
                    os.close(master)
                    if process.poll() is None:
                        process.kill()
                        process.wait()
            else:
                subprocess.run([CODEX, "exec", "resume", *config, target, question], cwd=project, env=target_env,
                               check=True, capture_output=True, text=True, timeout=35)
            submitted = user_request()
            assert submitted, "Codex did not send the conversation prompt to the target provider"
            request = json.dumps(submitted["input"], ensure_ascii=False)
            missing = [text for text in previous_text if text not in request]
            assert not missing, missing
            assert secret not in request and "rs_a8_encrypted" not in request

        original, path = fixture(home, project, [
            event("response_item", message("user", "Use handoff key PEAR-439-BEAM.")),
            event("response_item", {"type": "reasoning", "id": "rs_a8_encrypted", "summary": [],
                                    "encrypted_content": secret}),
            event("response_item", {"type": "custom_tool_call_output", "call_id": "patch",
                                    "output": [{"type": "input_text", "text": "PATCH_COMPLETE_X31"}]}),
            event("response_item", message("assistant", "The project plan is ready.")),
            event("response_item", message("user", "Use the second IDE constraint IDE-ROUND-2.")),
            event("response_item", message("assistant", "IDE-ROUND-2 is recorded.")),
        ])
        original_data = path.read_bytes()
        native, _ = fixture(login_home, project, [
            event("response_item", message("user", "Native context NATIVE-77.")),
        ], model_provider="mock")
        def recover(*args):
            return subprocess.run([str(tool), CODEX, str(project), *args], cwd=project, env=env,
                                  check=True, capture_output=True, text=True, timeout=40).stdout

        def footer_id(output):
            return subprocess.run([str(tool), CODEX, str(project), "footer"], input=output,
                                  check=True, capture_output=True, timeout=5).stdout.decode().strip()

        def recognize_picker_selection(frames, rows, cols, command_center):
            script = """
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const macos = process.argv[1];
const { Terminal } = require(path.join(macos, 'vendor/xterm.js'));
const { frames, rows, cols, commandCenter } = JSON.parse(fs.readFileSync(0, 'utf8'));
const html = fs.readFileSync(path.join(macos, 'index.html'), 'utf8');
const context = vm.createContext({});
vm.runInContext(html.slice(html.indexOf('function codexRecoveryTarget('), html.indexOf('function receiveCLIEvent(')), context);
const terminal = new Terminal({ rows, cols });
(async () => {
  const [start, picker, result] = frames.map(frame => Buffer.from(frame, 'base64'));
  const write = data => new Promise(resolve => terminal.write(data, resolve));
  await write(start);
  await write(picker);
  const pickerScreen = context.codexRecoveryScreen(terminal);
  assert.ok(commandCenter ? context.isCodexCommandCenter(pickerScreen) : context.isCodexResumePicker(pickerScreen),
    pickerScreen);
  await write(result);
  const screen = context.codexRecoveryScreen(terminal);
  const selection = context.codexRecoveryTarget(screen);
  assert.ok(selection, screen);
  console.log(JSON.stringify(selection));
  terminal.dispose();
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
            payload = {"frames": [base64.b64encode(frame).decode() for frame in frames],
                       "rows": rows, "cols": cols, "commandCenter": command_center}
            result = subprocess.run(["node", "-e", script, str(MACOS)], input=json.dumps(payload),
                                    capture_output=True, text=True, timeout=5)
            assert result.returncode == 0, result.stderr
            return json.loads(result.stdout)

        def choose_from_picker(picker_home, start, target_title, error, config=(), command_center=False):
            master, slave = pty.openpty()
            rows, cols = (34, 120) if command_center else (24, 88)
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
            picker_env = dict(env, CODEX_HOME=str(picker_home), TERM="xterm-256color")
            trace_dir = None
            if command_center:
                folder, log_filter, *trace_config = json.loads(recover("trace-config"))
                trace_dir = Path(folder)
                picker_env["RUST_LOG"] = log_filter
                config = (*config, *trace_config)
            process = subprocess.Popen([CODEX, "resume", start, "--no-daemon", *config], cwd=project,
                                       env=picker_env, stdin=slave, stdout=slave, stderr=slave)
            os.close(slave)

            def read_until(pattern):
                output = b""
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    if select.select([master], [], [], 0.1)[0]:
                        chunk = os.read(master, 8192)
                        if not chunk:
                            break
                        output += chunk
                        for _ in range(chunk.count(b"\x1b[6n")):
                            os.write(master, b"\x1b[1;1R")
                        if re.search(pattern, output):
                            return output
                raise AssertionError((pattern, output[-3000:]))

            try:
                startup = read_until(b"PICKER-START")
                if command_center:
                    os.write(master, b"/agents")
                    startup += read_until(rb"/agents.{0,60}open the agent command center")
                else:
                    os.write(master, b"/resume")
                    startup += read_until(rb"/resume.{0,60}resume a saved chat")
                os.write(master, b"\r")
                picker = read_until(target_title.encode())
                if command_center:
                    os.write(master, b"\x1b[B")
                    picker += read_until(target_title.encode())
                    trace_log = trace_dir / "codex-tui.log"
                    offset = trace_log.stat().st_size
                else:
                    os.write(master, target_title.encode())
                    picker += read_until(rb"Search:.*" + target_title.encode())
                os.write(master, b"\r")
                rejection = read_until(error)
                selection = recognize_picker_selection([startup, picker, rejection], rows, cols, command_center)
                if command_center:
                    assert selection["fromCommandCenter"] is True
                    time.sleep(.1)
                    new_records = trace_log.read_bytes()[offset:]
                    if selection["dismissPicker"]:
                        for _ in range(2):
                            os.write(master, b"\x1b")
                            time.sleep(.15)
                    selection = subprocess.run([str(tool), CODEX, str(project), "trace-thread"], input=new_records,
                                               check=True, capture_output=True, timeout=5).stdout.decode().strip()
                os.write(master, b"\x04")
                footer = read_until(rb"codex resume [0-9a-f-]{36}\r\n")
                assert process.wait(timeout=10) == 0
                return selection, footer_id(footer)
            finally:
                os.close(master)
                if process.poll() is None:
                    process.kill()
                    process.wait()
                if trace_dir:
                    shutil.rmtree(trace_dir)

        id_line = f"Session ID: {original}\r\n".encode()
        assert footer_id(id_line) == ""
        assert footer_id(b"\x1b[?2004l" + id_line) == original

        listed = recover("list").splitlines()
        assert f"{original} a8ide false" in listed, listed
        assert f"{native} mock true" in listed, listed
        assert recover(native, "login", "login").split() == [native, "false"]
        recovered, shortened = recover(original, "ide", "login").split()
        assert recovered != original and shortened == "false"
        verify(recovered, ["PEAR-439-BEAM", "PATCH_COMPLETE_X31", "IDE-ROUND-2"], "What was agreed before switching?",
               interactive=True, target_env=dict(env, CODEX_HOME=str(login_home)))
        a8_config = ("-c", 'model_provider="a8ide"', "-c", 'model_providers.a8ide.name="A8 Test"',
                     "-c", f'model_providers.a8ide.base_url="http://127.0.0.1:{server.server_port}/v1"',
                     "-c", 'model_providers.a8ide.wire_api="responses"')

        picker_home = base / "picker-codex"
        picker_home.mkdir()
        shutil.copy(home / "config.toml", picker_home / "config.toml")

        def picker_thread(title, provider):
            return fixture(picker_home, project, [event("response_item", message("user", title))],
                           model_provider=provider, history_mode="legacy")[0]

        ide_start = picker_thread("PICKER-START-IDE", "a8ide")
        native_start = picker_thread("PICKER-START-NATIVE", "mock")
        openai_picked = picker_thread("PICKER-OPENAI-42", "openai")
        selection, footer = choose_from_picker(picker_home, ide_start, "PICKER-OPENAI-42",
                                               rb"code -32600", a8_config)
        assert selection == openai_picked
        assert footer == ide_start

        selection, footer = choose_from_picker(picker_home, native_start, "PICKER-START-IDE", rb"start fresh")
        assert selection is True
        assert footer == ide_start
        picker_env = dict(env, CODEX_HOME=str(picker_home))
        recovered_selection = subprocess.run([str(tool), CODEX, str(project), openai_picked, "ide", "ide", *a8_config],
                                             cwd=project, env=picker_env, check=True, capture_output=True,
                                             text=True, timeout=40).stdout.split()[0]
        verify(recovered_selection, ["PICKER-OPENAI-42"], "Continue the selected CLI conversation.",
               interactive=True, target_env=picker_env, config=a8_config)

        center_home = base / "command-center-codex"
        center_home.mkdir()
        shutil.copy(home / "config.toml", center_home / "config.toml")
        center_start, _ = fixture(center_home, project, [
            event("response_item", message("user", "PICKER-START-CENTER")),
        ], history_mode="legacy")
        center_target, _ = fixture(center_home, project, [
            event("response_item", message("user", "CENTER-TARGET-17")),
        ], model_provider="openai", history_mode="legacy")
        selection, footer = choose_from_picker(center_home, center_start, "CENTER-TARGET-17",
                                               rb"Return to command center", a8_config, command_center=True)
        assert selection == center_target
        assert footer == center_start
        center_env = dict(env, CODEX_HOME=str(center_home))
        recovered_selection = subprocess.run([str(tool), CODEX, str(project), selection, "ide", "ide", *a8_config],
                                             cwd=project, env=center_env, check=True, capture_output=True,
                                             text=True, timeout=40).stdout.split()[0]
        verify(recovered_selection, ["CENTER-TARGET-17"], "Continue the command center selection.",
               interactive=True, target_env=center_env, config=a8_config)
        assert "PICKER-START-CENTER" not in json.dumps(received)

        recovered, _ = recover(recovered, "login", "ide", *a8_config).split()
        verify(recovered, ["PEAR-439-BEAM", "What was agreed before switching?", "Received."],
               "What did we just discuss?", config=a8_config)
        openai, openai_path = fixture(login_home, project, [
            event("response_item", message("user", "Keep original OpenAI context OPENAI-63.")),
            event("response_item", message("assistant", "OPENAI-63 is recorded.")),
            event("response_item", message("user", "Keep the follow-up constraint NATIVE-ROUND-2.")),
            event("response_item", message("assistant", "The follow-up is recorded.")),
        ], model_provider="openai")
        openai_data = openai_path.read_bytes()
        listed = recover("list").splitlines()
        assert f"{openai} openai true" in listed, listed
        recovered, _ = recover(openai, "login", "ide", *a8_config).split()
        assert recovered != openai
        verify(recovered, ["OPENAI-63", "NATIVE-ROUND-2"], "Continue from the original conversation.",
               interactive=True, config=a8_config)
        assert openai_path.read_bytes() == openai_data
        target, shortened = migrate(original)
        assert not shortened
        verify(target, ["PEAR-439-BEAM", "PATCH_COMPLETE_X31", "The project plan is ready."], "What was our handoff key?",
               interactive=True)
        assert path.read_bytes() == original_data
        next_target, _ = migrate(target)
        verify(next_target, ["PEAR-439-BEAM", "What was our handoff key?", "Received."], "Continue with the agreed key.")

        fork, _ = fixture(home, project, [
            event("response_item", message("user", "Use the branch-only setting FORK-61.")),
        ], history_base={"thread_id": original, "end_byte_offset": len(original_data),
                         "end_ordinal_exclusive": len(original_data.splitlines()) - 1})
        target, _ = migrate(fork)
        verify(target, ["PEAR-439-BEAM", "FORK-61"], "What are the original and branch settings?")

        original, _ = fixture(home, project, [
            event("response_item", message("user", "Keep initial constraint FIRST-23.")),
            event("response_item", message("assistant", "This old output exceeds the context budget. " * 2_000)),
            event("compacted", {"message": "Earlier confirmed decision SUMMARY-74.", "replacement_history": [
                {"type": "compaction", "id": "cmp_a8", "encrypted_content": secret},
            ]}),
            event("response_item", message("user", "Next action RECENT-51.")),
        ])
        target, shortened = migrate(original)
        assert shortened
        verify(target, ["FIRST-23", "SUMMARY-74", "RECENT-51"], "Which decision and next action did we record?")
        server.shutdown()
    print("Codex continuity verified at the target provider after process restart, repeat migration and compaction.")


def verify_live_model(project, home, env, received, change_model=None, config=(), title_started=None):
    native = title_started is not None
    master, slave = pty.openpty()
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
    process = subprocess.Popen([CODEX, "--no-alt-screen", *config], cwd=project,
                               env=dict(env, TERM="xterm-256color"),
                               stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    screen = bytearray()
    done = b"state=done:app=codex"

    def wait_for(description, ready):
        deadline = time.monotonic() + 30
        while not ready() and time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                screen.extend(chunk)
        assert ready(), (description, bytes(screen[-1500:]))

    def submit(text):
        os.write(master, text.encode())
        time.sleep(0.08)
        os.write(master, b"\r")

    def thread_ids():
        return [json.loads(log.read_text().splitlines()[0])["payload"]["id"]
                for log in (home / "sessions").rglob("rollout-*.jsonl")]

    def check_empty_composer():
        # The status marker can arrive before the TUI frame restores the composer.
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and select.select([master], [], [], 0.35)[0]:
            chunk = os.read(master, 65536)
            if not chunk:
                break
            screen.extend(chunk)
        verify_empty_composer(screen, project.name if change_model else "")

    try:
        wait_for("Codex ready", lambda: b"state=idle:app=codex" in screen)
        submit("Remember LIVE-MODEL-CONTEXT-42")
        wait_for("first turn complete", lambda: len(received) >= 1 and screen.count(done) >= 1)
        first = received[0][-1] if change_model else received[0]
        assert first["model"] == "gpt-6.2-sol", first["model"]
        original_ids = thread_ids()
        assert len(original_ids) == 1
        if native:
            submit("SIMULATE-QUOTA")
            wait_for("native quota error", lambda: b"usage limit" in screen.lower())
        if change_model:
            check_empty_composer()
            if native:
                assert re.findall(rb"state=([a-z]+):app=codex", screen)[-1] in (b"idle", b"done", b"error")
                assert title_started.wait(5), "Codex did not start an overlapping title request"
            change_model()
        else:
            submit("/model gpt-6.2-astra")
            wait_for("model selected", lambda: b"Model changed to gpt-6.2-astra low for this session only" in screen)
        submit("What should you remember?")
        wait_for("second turn complete", lambda: len(received) >= 2 and screen.count(done) >= 2)
        second = received[-1][-1] if change_model else received[-1]
        assert second["model"] == ("vendor-b/any-model" if change_model else "gpt-6.2-astra"), second["model"]
        assert "LIVE-MODEL-CONTEXT-42" in json.dumps(second["input"])
        assert thread_ids() == original_ids
        if change_model:
            check_empty_composer()
        if native:
            change_model("native")
            submit("Continue back on the ChatGPT model.")
            wait_for("native turn after switching back", lambda: len(received) >= 4 and screen.count(done) >= 3)
            assert received[-1][-1]["model"] == "gpt-6.2-sol"
            assert "What should you remember?" in json.dumps(received[-1][-1]["input"])
            assert thread_ids() == original_ids
        os.write(master, b"\x04")
        wait_for("normal exit", lambda: original_ids[0].encode() in screen)
        assert process.wait(timeout=5) == 0
    finally:
        os.close(master)
        if process.poll() is None:
            process.kill()
            process.wait()
    print("Codex used the new model on the second turn with the original thread ID and context.")


def verify_empty_composer(screen, footer_directory=""):
    script = r"""
const { Terminal } = require(process.argv[1]);
const fs = require('node:fs');
const term = new Terminal({ cols: 120, rows: 30 });
term.write(fs.readFileSync(0), () => {
    const buffer = term.buffer.active;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true);
    if (buffer.cursorX !== 2 || !/^›(?: Ask Codex to do anything)?\s*$/.test(line)) {
        const visible = Array.from({ length: term.rows }, (_, row) =>
            buffer.getLine(buffer.baseY + row)?.translateToString(true)).filter(text => text?.startsWith('›'));
        console.error('Unexpected empty composer', buffer.cursorX, buffer.cursorY, JSON.stringify(line), visible);
        process.exitCode = 1;
    }
    if (process.argv[2]) {
        const footer = Array.from({ length: term.rows - buffer.cursorY - 1 }, (_, offset) =>
            buffer.getLine(buffer.baseY + buffer.cursorY + 1 + offset)?.translateToString(true)).join('\n');
        if (footer.includes('gpt-6.2-sol') || !footer.includes(process.argv[2]) || !/\b0\.\d+\.\d+\b/.test(footer)) {
            console.error('Expected directory and Codex version without the stale model in the footer', JSON.stringify(footer));
            process.exitCode = 1;
        }
    }
});
"""
    subprocess.run(["node", "-e", script, str(MACOS / "vendor" / "xterm.js"), footer_directory],
                   input=bytes(screen), check=True)


def verify_routed_model(project, home, env, received, port_a, port_b, title_started=None):
    native = title_started is not None
    entry = project.parent / "main.swift"
    entry.write_text("""
import Foundation

func target(_ port: String, _ modelID: String, _ key: String) -> CodexModelRouter.Target {
    let model = IDEModel(id: modelID, name: modelID, modelID: modelID,
                         context: 128_000, output: 8192, revision: "revision")
    let provider = IDEModelProvider(id: port, name: port, baseURL: "http://127.0.0.1:" + port + "/v1",
                                    wire: .responses, bearer: true, hasKey: true, revision: "revision", models: [model])
    return CodexModelRouter.Target(provider: provider, model: model, key: key)
}

let first = target(CommandLine.arguments[1], "gpt-6.2-sol", "key-a")
let second = target(CommandLine.arguments[2], "vendor-b/any-model", "key-b")
let native = CommandLine.arguments.contains("native")
let configuration = try CodexConversation.configurationForModelRouting(executable: CommandLine.arguments[3],
    project: URL(fileURLWithPath: CommandLine.arguments[4]), environment: [:], native: false)
let router = try CodexModelRouter(target: native ? nil : first, nativeAccount: native ? "a8-test-account" : nil,
                                   nativeUpstream: URL(string: "http://127.0.0.1:" + CommandLine.arguments[1] + "/backend-api/codex")!)
let launch = try native ? ModelCLILaunch.nativeCodex(executable: "").usingNativeCodexRouter(router,
    context: first.model.context, statusLine: configuration.statusLine) :
    ModelCLILaunch.make(client: "codex", executable: "", provider: first.provider, model: first.model,
                        key: first.key).usingCodexRouter(router, context: first.model.context, statusLine: configuration.statusLine)
let info = try JSONSerialization.data(withJSONObject: ["args": native ? Array(launch.arguments.dropFirst(4)) : launch.arguments,
                                                     "env": launch.environment, "routerURL": router.baseURL,
                                                     "nativeRouterURL": router.nativeBaseURL, "routerToken": router.token])
print(String(decoding: info, as: UTF8.self))
fflush(stdout)
while let command = readLine() {
    try router.select(command == "native" ? nil : second)
    print("selected")
    fflush(stdout)
}
router.stop()
""")
    tool = project.parent / "router"
    sources = ["CodexConversation.swift", "CodexModelRouter.swift", "ModelCLILaunch.swift", "ModelSettings.swift",
               "CLIPluginManager.swift", "ProviderCredentialStore.swift", "A8AccountAuth.swift", "ProviderModelCatalog.swift"]
    subprocess.run(["swiftc", "-module-cache-path", "/private/tmp/a8-swift-cache",
                    *(str(MACOS / file) for file in sources), str(entry), "-o", str(tool)], check=True)
    with (home / "config.toml").open("a") as settings:
        settings.write('\n[tui]\nstatus_line = ["model", "current-dir", "model-with-reasoning", "codex-version"]\n')
    router = subprocess.Popen([str(tool), str(port_a), str(port_b), CODEX, str(project), *(["native"] if native else [])],
                              env=env, text=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        info = json.loads(router.stdout.readline())

        def change_model(route="switch"):
            router.stdin.write(route + "\n")
            router.stdin.flush()
            assert router.stdout.readline().strip() == "selected"

        if native:
            config = (home / "config.toml").read_text().replace('model_provider = "mock"', 'model_provider = "openai"')
            (home / "config.toml").write_text('cli_auth_credentials_store = "file"\n'
                f'chatgpt_base_url = "http://127.0.0.1:{port_a}/backend-api/"\n' + config)
            now = datetime.now(timezone.utc)
            claims = {"exp": int((now + timedelta(hours=1)).timestamp()),
                      "email": "fixture@example.test",
                      "https://api.openai.com/auth": {"chatgpt_account_id": "a8-test-account",
                                                     "chatgpt_user_id": "a8-test-user", "chatgpt_plan_type": "plus"}}
            payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
            (home / "auth.json").write_text(json.dumps({"auth_mode": "chatgpt", "last_refresh": now.isoformat(),
                "tokens": {"id_token": "eyJhbGciOiJub25lIn0." + payload + ".fixture",
                           "access_token": "test-chatgpt-token", "refresh_token": "unused", "account_id": "a8-test-account"}}))
        verify_live_model(project, home, dict(env, **info["env"]), received, change_model, info["args"], title_started)
        destinations = [(port, path, auth, request["model"]) for port, path, auth, request in received]
        first = (port_a, "/backend-api/codex/responses", "Bearer test-chatgpt-token", "gpt-6.2-sol") if native else (
            port_a, "/v1/responses", "Bearer key-a", "gpt-6.2-sol")
        assert destinations and destinations[0] == first, destinations
        first_b = next(index for index, destination in enumerate(destinations) if destination[0] == port_b)
        # Codex can use a different native model for auxiliary requests such as titles.
        assert all(item[:3] == first[:3] for item in destinations[:first_b]), destinations
        assert all(item == (port_b, "/v1/responses", "Bearer key-b", "vendor-b/any-model")
                   for item in destinations[first_b:-1 if native else None]), destinations
        if native:
            assert destinations[-1] == first, destinations
            change_model()

        # Replay the wire format produced by the previous provider. Codex can
        # omit response item IDs itself, so send the exact input to the router.
        prior_message = dict(message("assistant", "Keep the previous provider's reply."), id="chatcmpl_fixture_msg_0")
        valid_message = dict(message("assistant", "Keep the valid ID."), id="msg_fixture")
        call = {"type": "function_call", "call_id": "call_fixture", "name": "lookup", "arguments": "{}"}
        result = {"type": "function_call_output", "call_id": "call_fixture", "output": "Previous tool result"}
        prior_request = received[first_b][-1]
        request = dict(prior_request, input=[prior_message, valid_message, call, result, message("user", "Continue.")])
        headers = {"Content-Type": "application/json", "Authorization": "Bearer " + info["routerToken"]}
        url = info["routerURL"] + "/responses"
        if native:
            url = info["nativeRouterURL"] + "/responses/lite"
            headers.update({"ChatGPT-Account-Id": "a8-test-account", "Authorization": "Bearer test-chatgpt-token"})
        try:
            with urlopen(Request(url, data=json.dumps(request).encode(), headers=headers), timeout=5) as response:
                assert b"response.completed" in response.read()
        except HTTPError as error:
            raise AssertionError(error.read().decode()) from error
        assert received[-1][0] == port_b
        assert received[-1][-1]["input"] == [message("assistant", "Keep the previous provider's reply."),
                                              valid_message, call, result, message("user", "Continue.")]
    finally:
        router.stdin.close()
        router.wait(timeout=10)


if __name__ == "__main__":
    main(live_model_only="--live-model" in sys.argv[1:], routed_model_only="--routed-model" in sys.argv[1:],
         native_model_only="--native-model" in sys.argv[1:])
