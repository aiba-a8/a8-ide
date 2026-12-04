"""Run on macOS with Swift, Node.js, Codex and permission to bind a loopback socket."""
import base64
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
import tempfile
import termios
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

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


def main():
    if not CODEX:
        raise SystemExit("Codex CLI is required")
    received = []
    secret = "OLD_A8_ENCRYPTED_TEST_RECORD"

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append(request)
            output = {
                "id": "msg_a8", "type": "message", "role": "assistant", "status": "completed",
                "content": [{"type": "output_text", "text": "Received.", "annotations": []}],
            }
            response = {
                "id": "resp_a8", "object": "response", "created_at": 1796118000, "status": "completed",
                "model": "gpt-6.2-sol", "output": [output],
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
        threading.Thread(target=server.serve_forever, daemon=True).start()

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
                    assert process.poll() == 0, (len(received), sent_exit, screen[-3000:])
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


if __name__ == "__main__":
    main()
