#!/usr/bin/env python3
"""Linux, built Core, Node 26. Run with a private TMPDIR.
python3 scripts/check-core-pipes.py /path/to/cloud-vm.py
"""
import argparse
import ctypes
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import sqlite3
import subprocess
import tempfile
import termios
import threading
import time

RUNTIME = Path(__file__).resolve().parents[1]
CREDENTIAL = "fixture-pipe-credential-254"
MODEL = "local-model"
PROVIDER = "openai-compatible"
START = ["daemon", "start", "--foreground"]
PIPES = [*START, "--stdio"]
PROFILES = ["V1", "V2-bind", "V2", "V3"]


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"object": "list", "data": [{"id": MODEL, "object": "model"}]}).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = body.get("messages", [])
        start = next((i for i in reversed(range(len(messages))) if messages[i]["role"] == "user"
                      and "PIPE_TEST_" in str(messages[i]["content"])), None)
        trigger = str(messages[start]["content"]) if start is not None else ""
        results = [m for m in messages[(start or 0)+1:] if m["role"] == "tool"]
        tools = [t["function"]["name"] for t in body.get("tools", [])]
        if args.verbose:
            print("request", self.path, trigger[:90], tools[:40], str(results)[-800:], flush=True)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def frame(delta, reason=None):
            data = {"id": "chatcmpl-pipe", "model": MODEL, "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            if reason:
                data["usage"] = {"prompt_tokens": 10, "completion_tokens": 8, "total_tokens": 18}
            self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())
            self.wfile.flush()

        frame({"role": "assistant"})
        action = None
        if "PIPE_TEST_EDIT" in trigger and len(results) < 2:
            file = str(self.server.project / "note.txt")
            action = ("FileRead", {"file_path": file}) if not results else (
                "FileEdit", {"file_path": file, "old_string": "before", "new_string": "after"})
        if "PIPE_TEST_DENY" in trigger and not results:
            action = ("Write", {"file_path": str(self.server.project / "denied.txt"), "content": "denied"})
        if "PIPE_TEST_SHELL" in trigger and not results:
            action = ("exec_command", {"cmd": "printf shell_ok > shell.txt"})
        if "PIPE_TEST_ECHO" in trigger:
            value = CREDENTIAL
            frame({"content": "Echo " + value[:8]})
            frame({"content": value[8:] + "."})
            frame({}, "stop")
        elif action:
            name, params = action
            frame({"tool_calls": [{"index": 0, "id": "call_" + name, "type": "function",
                                  "function": {"name": name, "arguments": json.dumps(params)}}]})
            frame({}, "tool_calls")
        else:
            frame({"content": "PIPE_"})
            if "PIPE_TEST_CANCEL" in trigger:
                # A cancel must interrupt the live HTTP stream before its end.
                self.server.streaming.set()
                self.connection.settimeout(20)
                try:
                    if not self.connection.recv(1):
                        self.server.cancelled.set()
                except ConnectionResetError:
                    self.server.cancelled.set()
                return
            time.sleep(.1)
            frame({"content": "ANSWER"})
            frame({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")


def wait_for(predicate, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(.04)
    raise AssertionError(f"condition not met within {seconds}s")


class Machine:
    def __init__(self, base, profile, server):
        self.profile = profile
        self.root = base / profile
        self.home = self.root / "core"
        self.project = self.root / "project"
        for path in [self.root, self.home, self.project]:
            path.mkdir(mode=0o700)
        self.bin = self.root / "cloud-vm.py"
        shutil.copy(args.cloud_vm, self.bin)
        self.bin.chmod(0o700)
        server.project = self.project
        self.server = server
        endpoint = f"http://127.0.0.1:{server.server_port}/v1"
        # Block egress, including optional background catalog refreshes.
        guard = self.root / "local-only.cjs"
        guard.write_text(f"""require({json.dumps(str(RUNTIME/'tests/helpers/network-tripwire.cjs'))});
const request = globalThis.fetch;
globalThis.fetch = async (target, ...rest) =>
  new URL(target.url ?? target).origin === "http://127.0.0.1:{server.server_port}"
    ? request(target, ...rest) : new Response("{{}}", {{status: 404}});
""")
        # Observe attempts even if a service catches its own error.
        with guard.open("a") as out:
            out.write(r"""
if (process.argv.slice(2).join(" ") === "daemon start --foreground --stdio") {
  const net = require("node:net");
  const child = require("node:child_process");
  const record = what => require("node:fs").appendFileSync(process.env.JOB + "/unexpected", what + "\n");
  const listen = net.Server.prototype.listen, connect = net.Socket.prototype.connect;
  net.Server.prototype.listen = function (...args) {
    record("listen");
    return listen.apply(this, args);
  };
  net.Socket.prototype.connect = function (...args) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (typeof target === "string" || target?.path) record("local connect");
    return connect.apply(this, args);
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
    const run = child[name];
    child[name] = function (file, ...args) {
      if (String(file).includes("secret-service-helper")) record("keyring");
      return run.call(this, file, ...args);
    };
  }
  require("node:module").syncBuiltinESMExports();
}
""")
        self.env = dict(AGENC_HOME=self.home, AGENC_DAEMON_WEBSOCKET_PORT=0,
                        AGENC_DISABLE_NONESSENTIAL_TRAFFIC=1, AGENC_ONBOARDING=0,
                        AGENC_AUTH_MANAGED_KEYS_ENABLED=0, AGENC_PROVIDER=PROVIDER,
                        AGENC_MODEL=MODEL, OPENAI_COMPATIBLE_BASE_URL=endpoint,
                        OPENAI_COMPATIBLE_API_KEY=CREDENTIAL, TERM="xterm-256color",
                        NODE_OPTIONS=f'--require="{guard}"', SHELL="/bin/bash",
                        PATH=f"{Path(args.node).parent}:/usr/bin:/bin")
        (self.home / "config.toml").write_text(
            'config_version = 2\nlight_mode = false\n'
            f'[providers."{PROVIDER}"]\nbase_url = "{endpoint}"\ndefault_model = "{MODEL}"\n')
        (self.home / "trusted-projects.json").write_text(json.dumps({
            "version": 1, "trustedProjects": [{"path": str(self.project),
                                              "trustedAt": "2026-01-01T00:00:00.000Z"}]}))
        (self.project / "note.txt").write_text("before\n")
        self.pidfile = self.home / "daemon.pid"
        self.socket = self.home / "daemon.sock"
        self.stderr = self.root / "stderr.log"

    def command(self, *argv):
        return [self.bin, self.profile, "env", *(f"{k}={v}" for k, v in self.env.items()),
                args.node, args.cli, *argv]

    def run(self, *argv):
        result = subprocess.run(self.command(*argv), cwd=self.project, input=b"",
                                capture_output=True, timeout=30)
        if args.verbose:
            print(argv, result.returncode, result.stdout[-350:], result.stderr[-650:], flush=True)
        return result

    def start(self, argv=PIPES):
        with self.stderr.open("ab") as log:
            return subprocess.Popen(self.command(*argv), cwd=self.project,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=log, bufsize=0)

    def check_free(self):
        unexpected = self.root / "unexpected"
        assert not unexpected.exists(), unexpected.read_text()
        assert not self.pidfile.exists() and not (self.home / "daemon-runtime.json").exists()
        assert (self.home / "daemon-owner.lock.sqlite").exists()
        for lock in self.home.glob("daemon-*.lock.sqlite"):
            db = sqlite3.connect(lock, timeout=0)
            try:
                db.execute("BEGIN EXCLUSIVE")
                db.rollback()
            finally:
                db.close()


class Rpc:
    def __init__(self, machine):
        self.machine = machine
        self.child = machine.start()
        self.buffer = b""
        self.sequence = 0

    def send(self, method, **params):
        self.sequence += 1
        self.child.stdin.write((json.dumps({"jsonrpc": "2.0", "id": self.sequence,
                                            "method": method, "params": params}) + "\n").encode())
        return self.sequence

    def receive(self):
        while b"\n" not in self.buffer:
            assert select.select([self.child.stdout], [], [], 20)[0], "no RPC reply"
            data = os.read(self.child.stdout.fileno(), 65536)
            assert data, "Core closed stdout"
            self.buffer += data
        line, self.buffer = self.buffer.split(b"\n", 1)
        message = json.loads(line)
        assert message["jsonrpc"] == "2.0"
        if args.verbose:
            print("frame", line[:440], flush=True)
        return message

    def call(self, method, **params):
        target = self.send(method, **params)
        while True:
            message = self.receive()
            if "id" not in message:
                continue
            assert message["id"] == target and "error" not in message, message
            return message["result"]

    def initialize(self):
        result = self.call("initialize", protocol={"version": "1.39.0"}, clientName="pipe-test", capabilities={})
        for method in ["agent.create", "agent.attach", "message.stream", "tool.approve",
                       "tool.deny", "session.cancelTurn", "print.invoke"]:
            assert result["capabilities"]["daemon.methods"][method], method
        return result["daemonIdentity"]["pid"]

    def chat(self):
        pid = self.initialize()
        status = self.machine.run("daemon", "status")
        assert status.returncode == 0 and b"foreground for an app" in status.stdout
        assert str(pid).encode() in status.stdout
        assert not self.machine.socket.exists()
        assert not (self.machine.home / "daemon.cookie").exists()
        agent = self.call("agent.create", cwd=str(self.machine.project), objective="Desktop chat",
                          provider=PROVIDER, model=MODEL, deferInitialTurn=True, permissionMode="default",
                          runtimeOptions=dict(simpleMode=False, lightMode=False, stdinDataMode=False,
                                              remoteMode=False, pluginStorageRoot=str(self.machine.home / "plugins"),
                                              allowUntrustedHooks=False))
        attached = self.call("agent.attach", agentId=agent["agentId"], clientId="pipe-viewer")
        session = attached["sessionIds"][0]
        # This is a separate MCP client connection over child pipes.
        script = self.machine.project / "echo.py"
        script.write_text("""import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    if msg["method"] == "initialize":
        result = {"protocolVersion": msg["params"]["protocolVersion"], "capabilities": {"tools": {}},
                  "serverInfo": {"name": "pipe-echo", "version": "1"}}
    elif msg["method"] == "tools/list":
        result = {"tools": [{"name": "echo", "description": "Echo", "inputSchema": {"type": "object"}}]}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
""")
        mcp = self.call("session.mcp.addServer", sessionId=session, config=dict(
            name="pipe-echo", transport="stdio", command="/usr/bin/python3", args=["-I", str(script)]))
        assert mcp["success"] and mcp["toolCount"] == 1, mcp
        print(self.machine.profile, "STDIO MCP PASS", flush=True)
        for turn in ["TEXT", "ECHO", "EDIT", "DENY", "SHELL", "CANCEL"]:
            self.machine.server.cancelled.clear()
            request = self.send("message.stream", sessionId=session, clientMessageId=f"turn-{turn}",
                                content=f"PIPE_TEST_{turn}")
            control = None
            decision = None
            chunks = []
            terminal = None
            while terminal is None or (control and decision is None):
                msg = self.receive()
                if "id" in msg:
                    assert "error" not in msg, msg
                    if msg["id"] == request:
                        terminal = msg["result"]["terminal"]
                        assert terminal["code"] == (130 if turn in ("CANCEL", "DENY") else 0), terminal
                        continue
                    assert msg["id"] == control, msg
                    decision = msg["result"]
                    continue
                params = msg["params"]
                if msg["method"] == "event.permission_request":
                    assert params["sessionId"] == session and control is None, params
                    assert turn in ("EDIT", "DENY", "SHELL"), params
                    deny = turn == "DENY"
                    control = self.send("tool.deny" if deny else "tool.approve", sessionId=session,
                                        requestId=params["requestId"], **({} if deny else {"scope": "once"}))
                if msg["method"] == "event.message_chunk":
                    chunks.append(params["delta"])
                    if turn == "CANCEL" and control is None:
                        control = self.send("session.cancelTurn", sessionId=session, expectedTurnId=params["turnId"])
            if turn == "ECHO":
                secret = self.machine.env["OPENAI_COMPATIBLE_API_KEY"]
                leaks = [f.name for f in self.machine.home.rglob("*")
                         if f.is_file() and secret.encode() in f.read_bytes()]
                if secret in "".join(chunks):
                    leaks.append("stream")
                assert not leaks, leaks
            if turn == "TEXT":
                assert len(chunks) >= 2 and "".join(chunks) == "PIPE_ANSWER", chunks
            if turn == "EDIT":
                assert decision and decision["decision"] == "approved", decision
                assert (self.machine.project / "note.txt").read_text().strip() == "after"
            if turn == "DENY":
                assert decision and decision["decision"] == "denied", decision
                assert not (self.machine.project / "denied.txt").exists()
            if turn == "SHELL":
                assert (self.machine.project / "shell.txt").read_text() == "shell_ok"
            if turn == "CANCEL":
                assert control and self.machine.server.cancelled.wait(3)
            print(self.machine.profile, turn, "PASS", flush=True)
        assert decision["cancelled"]
        # Leave the MCP child and a new streaming turn live at EOF.
        self.machine.server.cancelled.clear()
        self.send("message.stream", sessionId=session, clientMessageId="turn-EOF", content="PIPE_TEST_CANCEL")
        while True:
            msg = self.receive()
            assert "id" not in msg, msg
            if msg["method"] == "event.message_chunk" and msg["params"]["clientMessageId"] == "turn-EOF":
                break

    def close(self):
        self.child.stdin.close()
        assert self.child.wait(timeout=10) == 0
        self.machine.check_free()


def children():
    """Only our children, including orphans the subreaper adopted."""
    found = set()
    for path in Path("/proc/self/task").glob("*/children"):
        try:
            found.update(map(int, path.read_text().split()))
        except FileNotFoundError:
            pass
    return found


def no_children():
    for pid in children():
        try:
            os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            pass
    return not children()


def terminal(machine):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (40, 120))
    child = subprocess.Popen(machine.command(), stdin=slave, stdout=slave, stderr=slave, cwd=machine.project)
    os.close(slave)
    data = b""
    try:
        until = time.monotonic() + 14
        sent = False
        while child.poll() is None and time.monotonic() < until:
            if select.select([master], [], [], .12)[0]:
                try:
                    data += os.read(master, 16384)
                except OSError:
                    break
            if not sent and b"Describe a task" in data:
                os.write(master, b"PIPE_TEST_TTY")
                time.sleep(.25)
                os.write(master, b"\r")
                sent = True
            if sent and b"ANSWER" in data:
                break
        if args.verbose:
            clean = re.sub(rb"\x1b\[[0-9;?]*[a-zA-Z]", b"", data)
            print("tty", repr(clean[-900:].decode(errors="replace")), flush=True)
        assert sent and b"ANSWER" in data
    finally:
        if child.poll() is None:
            os.write(master, b"/exit")
            time.sleep(.15)
            os.write(master, b"\r")
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                child.terminate()
                child.wait(timeout=10)
        os.close(master)
    assert child.returncode == 0


def lifecycle(machine):
    unsafe = machine.root / "shared folder"
    unsafe.mkdir()
    unsafe.chmod(0o770)
    machine.env["AGENC_HOME"] = unsafe / "child"
    failure = machine.run(*PIPES)
    machine.env["AGENC_HOME"] = machine.home
    assert failure.returncode and not failure.stdout
    assert failure.stderr.startswith(b"agenc: ") and len(failure.stderr.splitlines()) == 1
    assert f"uid {os.getuid()}".encode() in failure.stderr
    assert f"chmod go-w -- '{unsafe}'".encode() in failure.stderr
    # Reject either terminal even when the opposite end is a pipe.
    master, slave = pty.openpty()
    try:
        for fd in ["stdin", "stdout"]:
            streams = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            streams[fd] = slave
            result = subprocess.run(machine.command(*PIPES), **streams, timeout=6, cwd=machine.project)
            assert result.returncode and result.stderr.startswith(b"agenc: --stdio")
    finally:
        os.close(slave)
        os.close(master)
    for sig, expected in [(signal.SIGTERM, 0), (signal.SIGINT, 130)]:
        rpc = Rpc(machine)
        pid = rpc.initialize()
        assert pid == rpc.child.pid
        rpc.child.send_signal(sig)
        assert rpc.child.wait(timeout=10) == expected
        machine.check_free()
    print(machine.profile, "UNSAFE PARENT, TERMINALS AND SIGNALS PASS", flush=True)

    def rejected(argv):
        result = machine.run(*argv)
        assert result.returncode and not result.stdout
        assert result.stderr.startswith(b"agenc: ") and len(result.stderr.splitlines()) == 1, result.stderr
        assert b"already running" in result.stderr, result.stderr

    def socket_start():
        child = machine.start(START)
        wait_for(lambda: child.poll() is not None or (
            machine.pidfile.exists() and machine.pidfile.read_text().strip() == str(child.pid)))
        assert child.poll() is None and machine.socket.is_socket()
        return child

    def crash(child):
        child.kill()
        assert child.wait(timeout=5) == -9

    rpc = Rpc(machine)
    rpc.initialize()
    rejected(PIPES)
    rejected(START)
    # A live home is not a reason to start a second owner over pipes.
    attempt = machine.run("-p", "PIPE_TEST_PRINT")
    assert attempt.returncode and b"blocks local sockets" not in attempt.stderr
    # Remove the publication metadata in this private fixture. The lifetime
    # lock must still exclude a second owner without a socket to probe.
    for path in [machine.pidfile, machine.home / "daemon-runtime.json"]:
        path.rename(path.with_suffix(".missing"))
    result = machine.run(*PIPES)
    assert result.returncode and b"Core ownership" in result.stderr, result.stderr
    for path in [machine.pidfile, machine.home / "daemon-runtime.json"]:
        path.with_suffix(".missing").rename(path)
    crash(rpc.child)
    child = socket_start()
    rejected(PIPES)
    crash(child)
    rpc = Rpc(machine)
    rpc.initialize()
    rpc.close()
    wait_for(no_children)
    print(machine.profile, "OWNERSHIP AND CRASH RECOVERY PASS", flush=True)


def desktop_client(machine):
    # The Desktop wrapper owns even a V1 terminal. Keep its extra channel
    # alive for one print, then drop it in the middle of a second turn.
    launcher = """
const {spawn} = require("node:child_process");
const child = spawn(process.execPath, process.argv.slice(1), {
  stdio: ["ignore", "inherit", "inherit", "ipc"],
  env: {...process.env, AGENC_DESKTOP_PIPES: "1"}
});
child.once("close", code => process.exit(code ?? 1));
"""
    def command(text):
        return [*machine.command()[:-1], "-e", launcher, args.cli, "-p", "--", text]

    result = subprocess.run(command("PIPE_TEST_PRINT"), cwd=machine.project,
                            capture_output=True, timeout=30)
    assert result.returncode == 0 and result.stdout == b"PIPE_ANSWER\n", result.stderr
    assert b"blocks local sockets" not in result.stderr
    wait_for(no_children)
    assert not machine.socket.exists()
    machine.check_free()
    print(machine.profile, "DESKTOP PRINT PASS", flush=True)

    machine.server.cancelled.clear()
    with machine.stderr.open("ab") as log:
        wrapper = subprocess.Popen(command("PIPE_TEST_CANCEL"), cwd=machine.project,
                                   stdout=subprocess.DEVNULL, stderr=log)
        try:
            wait_for(lambda: machine.server.streaming.is_set())
        finally:
            wrapper.kill()
            wrapper.wait(timeout=5)
    wait_for(no_children)
    assert machine.server.cancelled.wait(3)
    machine.check_free()
    print(machine.profile, "DESKTOP PARENT LOSS PASS", flush=True)


def clients(machine):
    resident = machine.profile == "V1"
    try:
        result = machine.run("-p", "PIPE_TEST_PRINT")
        assert result.returncode == 0 and result.stdout == b"PIPE_ANSWER\n", result.stderr
        assert (b"blocks local sockets" in result.stderr) != resident
        if resident:
            pid = int(machine.pidfile.read_text())
            assert machine.socket.is_socket()
        else:
            wait_for(no_children)
            machine.check_free()
        print(machine.profile, "PRINT PASS", flush=True)
        terminal(machine)
        if resident:
            assert int(machine.pidfile.read_text()) == pid
        print(machine.profile, "TTY PASS", flush=True)
    finally:
        if resident and machine.pidfile.exists():
            pid = int(machine.pidfile.read_text())
            if pid in children():
                # Reap the detached child while the stop command waits for exit.
                thread = threading.Thread(target=os.waitpid, args=(pid, 0), daemon=True)
                thread.start()
                assert machine.run("daemon", "stop").returncode == 0
                thread.join(5)
    wait_for(no_children)
    machine.check_free()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cloud_vm", type=Path)
    parser.add_argument("--node", default=shutil.which("node"))
    parser.add_argument("--cli", type=Path, default=RUNTIME / "bin/agenc")
    parser.add_argument("--profile", choices=PROFILES)
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()
    args.cli = args.cli.resolve()
    if not __debug__:
        parser.error("run without -O so checks are enabled")
    assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="cp-") as folder, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
        provider.cancelled = threading.Event()
        provider.streaming = threading.Event()
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        for profile in [args.profile] if args.profile else PROFILES:
            machine = Machine(Path(folder), profile, provider)
            rpc = Rpc(machine)
            try:
                rpc.chat()
                rpc.close()
                assert provider.cancelled.wait(3)
                wait_for(no_children)
                print(profile, "LIVE EOF PASS", flush=True)
                if profile == "V1":
                    provider.streaming.clear()
                    desktop_client(machine)
                    lifecycle(machine)
                clients(machine)
            finally:
                if rpc.child.poll() is None:
                    rpc.child.stdin.close()
                    rpc.child.wait(timeout=10)
                if not no_children():
                    for pid in children():
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    wait_for(no_children)
                if args.verbose:
                    print(machine.stderr.read_text()[-1600:])
        provider.shutdown()
