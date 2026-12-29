"""Serves the session board and runs a queue of work items, a Claude Code session each.

    python server/serve.py [--port 8765] [--dir <board folder>] [--prompt "deliver #{id}"]
                           [--max-sessions 4] [--idle-minutes 15] [--wt-profile PowerShell]
                           [--terminal wtai,wt]

GET serves the board folder like `python -m http.server`, directory index
included, so the page reads `sessions/` the same way.

GET  api/queue -> {"prompt", "maxSessions", "held", "projects": [{"path", "name", "max", "busy"}], "items": [...]}
POST api/queue {"action": "add", "workItem": "1234", "cwd": "<a path from projects>"}
               {"action": "cancel" | "first" | "release", "id": "<item id>"}
               {"action": "limit", "cwd": "<a path from projects>", "max": 2}
               {"action": "open", "cwd": "<a path from projects>"}
               {"action": "orchestrate", "cwd": "<a path from projects>"}
               {"action": "focus", "sessionId": "<a session id>"}

An item starts when its project has a free slot (one by default, as two
sessions in one working copy get in each other's way) and fewer than
--max-sessions items run in all. Starting one opens an interactive
`claude --session-id <id> "<prompt>"` in its folder, in a new Windows Terminal
tab (or a new console window without it). The session then writes its own
status file, which says when the slot is free again: the session called the
board's board_status tool with "done" and its turn ended; it sat idle for
--idle-minutes with nothing in the background or scheduled; it ended; or it
stopped writing. "release" frees a slot by hand. A session started some other
way (by hand, or a /deliver outside the queue) takes a slot too while it is on a
work item and would hold one by the same rules ("busy" per project); an idle chat
session without a work item doesn't, nor does one with a plan. Against
--max-sessions it counts only while its project has items queued or running. While the newest memory sample a
session wrote shows RAM or commit charge too high, nothing new starts ("held").
The queue is kept in queue.json in
the board folder, so a restart picks it up.

"open" starts an empty `claude --session-id <id>` in a project right away. It
is not a queue item: it takes no slot, and memory pressure doesn't hold it (the
page asks first). "orchestrate" does the same with the fixed prompt
`orchestrate adopt`, at most once per project within ORCHESTRATE_MS: a finishing
orchestrator starts a successor that adopts the project's solo deliver sessions,
and two finishing at once must not start two.

"focus" brings a session that runs in wmux to the front there, by the terminal
its status file names (`wmux`).

Only a work item number and one of the projects that sessions have reported can
be sent: the server never runs text from a request.

Projects, slots and memory samples come from `sessions/` only, the status files
of sessions on this PC. Sessions in a sandbox write to `sandboxed/`, which the
page shows but this server never reads: a sandbox could write anything there,
such as a host folder as its project, and the queue would open an unsandboxed
claude in it.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WORK_ITEM = re.compile(r"^\d{1,9}$")
ITEM_ID = re.compile(r"^[0-9a-f]{12}$")
SESSION_ID = re.compile(r"^[0-9a-fA-F-]{8,64}$")
WMUX_SURFACE = re.compile(r"^surf-[0-9a-f-]{8,64}$")
MAX_PER_PROJECT = 8
TICK_S = 5
GONE_MS = 60_000  # a status file this old belongs to a session that is gone
START_MS = 180_000  # a started item with no status file after this never came up
ORCHESTRATE_PROMPT = "orchestrate adopt"
ORCHESTRATE_MS = START_MS  # a second "orchestrate" for a project inside this is refused
WMUX_START_S = 45  # how long wmux gets to come up when a session has to start it
WMUX_ANSWER_S = 40  # a busy PC can take well over the CLI's own 5 s to open a terminal
KEEP_ENDED = 20  # finished, failed and cancelled items kept for the page
KEEP_STARTED = 500  # session ids of trimmed items, so their sessions never count as outside ones
# Memory pressure, in percent of RAM and of the commit limit, that holds the queue:
# no new item starts from HOLD until both drop below RELEASE. The page's header
# strip turns orange at the same HOLD values.
RAM_HOLD, COMMIT_HOLD = 90, 90
RAM_RELEASE, COMMIT_RELEASE = 85, 85
MACHINE_STALE_MS = 180_000  # an older machine sample doesn't count
# The page from this repo rather than the board folder's copy, which a session
# only refreshes when it starts.
PAGE = Path(__file__).resolve().parent.parent / "dashboard" / "index.html"


class Server(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR lets a second server bind a port already in use and
    # never see a request; without it, a busy port fails at startup.
    allow_reuse_address = os.name != "nt"


def default_board_dir() -> Path:
    if os.environ.get("SESSION_BOARD_DIR"):
        return Path(os.environ["SESSION_BOARD_DIR"])
    config = os.environ.get("CLAUDE_CONFIG_DIR")
    return Path(config) / "board" if config else Path.home() / ".claude" / "board"


def known_projects(board: Path) -> list[dict]:
    """The folders sessions have run in, newest first: a repo's root, else the cwd."""
    seen: dict[str, dict] = {}
    for f in (board / "sessions").glob("*.json"):
        try:
            s = json.loads(f.read_text(encoding="utf-8"))
            path = (s.get("repo") or {}).get("root") or s["cwd"]
            name = (s.get("repo") or {}).get("name") or s.get("project") or path
            at = s.get("updatedAt") or 0
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue  # mid-write or malformed
        if not isinstance(path, str) or not os.path.isabs(path):
            continue
        key = os.path.normcase(os.path.normpath(path))
        if key not in seen or at > seen[key]["at"]:
            seen[key] = {"path": os.path.normpath(path), "name": name, "at": at}
    return [{"path": p["path"], "name": p["name"]} for p in sorted(seen.values(), key=lambda p: -p["at"])]


def local_host(headers, port: int) -> str | None:
    """Why a request didn't name this server by a loopback address, or None if it did.

    Every request goes through this, reads included. A page on another site
    can point its own name at 127.0.0.1 (DNS rebinding) and then read the
    board as if it were its own; its requests still carry its name as Host.
    curl or a script in a session sends 127.0.0.1:<port> and passes.
    """
    host = headers.get("Host", "")
    if host not in {f"127.0.0.1:{port}", f"localhost:{port}"}:
        return f"unexpected Host {host!r}"
    return None


def same_origin(headers, port: int) -> str | None:
    """Why a request didn't come from the board page itself, or None if it did.

    The Host check stops DNS rebinding. The JSON content type makes a browser
    send a preflight first, which this server never answers with CORS headers.
    """
    refused = local_host(headers, port)
    if refused:
        return refused
    host = headers["Host"]
    origin = headers.get("Origin")
    if origin is not None and origin != f"http://{host}":
        return f"unexpected Origin {origin!r}"
    if (headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
        return "Content-Type must be application/json"
    return None


def key(path: str) -> str:
    return os.path.normcase(os.path.normpath(path))


def check_project(body, projects: list[dict]) -> dict:
    """The project a request names by its `cwd`; raises ValueError otherwise."""
    if not isinstance(body, dict):
        raise ValueError("expected a JSON object")
    cwd = body.get("cwd")
    match = [p for p in projects if isinstance(cwd, str) and key(cwd) == key(p["path"])]
    if not match:
        raise ValueError("cwd is not a folder any session has run in")
    return match[0]


def check_folder(body, projects: list[dict]) -> dict:
    """The project a request to start a session names, if its folder still exists."""
    project = check_project(body, projects)
    if not os.path.isdir(project["path"]):
        raise ValueError(f"{project['path']} no longer exists")
    return project


def check_launch(body, projects: list[dict]) -> tuple[str, str]:
    """The work item and folder of a request to queue one; raises ValueError otherwise."""
    project = check_folder(body, projects)
    item = str(body.get("workItem", "")).strip().lstrip("#")
    if not WORK_ITEM.match(item):
        raise ValueError("workItem must be a work item number")
    return item, project["path"]


def check_id(body) -> str:
    item_id = body.get("id") if isinstance(body, dict) else None
    if not isinstance(item_id, str) or not ITEM_ID.match(item_id):
        raise ValueError("id must be a queue item id")
    return item_id


def check_max(body) -> int:
    n = body.get("max")
    if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= MAX_PER_PROJECT:
        raise ValueError(f"max must be a number from 1 to {MAX_PER_PROJECT}")
    return n


def slot_free(board: dict | None, started_at: int, now: int, idle_ms: int) -> str | None:
    """Why a running item's session no longer holds its slot, or None while it does.

    `board` is the session's status file, None until it writes one.
    """
    if board is None:
        return "never started" if now - started_at > START_MS else None
    state = board.get("state")
    if state == "ended":
        return "ended"
    if now - (board.get("updatedAt") or 0) > GONE_MS:
        return "gone"
    if state != "idle":
        return None  # running, needs you, or agents running
    if board.get("done"):
        return "done"
    busy = any(c.get("nextAt") for c in board.get("crons") or []) or board.get("shells")
    if not busy and now - (board.get("stateSince") or now) >= idle_ms:
        return "idle"
    return None


def outside_sessions(board: Path, queue_items: list[dict], now: int, idle_ms: int,
                     started: list | tuple = ()) -> dict[str, int]:
    """How many live sessions outside the queue hold a slot, by project key.

    Such a session is on a work item (`workItem` set) and would still hold its
    slot by `slot_free`'s rules, were it a queue item. A queue item's own
    session, in any state, never counts here, nor does one of an item `trim`
    dropped (`started`): a released item stays released. Neither does a session
    with a `plan`: an orchestrator works through the sessions it starts, and
    waits on the person at its gates.
    Projects match like `known_projects`: the repo root, else the cwd.
    """
    from_queue = {i.get("sessionId") for i in queue_items if i.get("sessionId")}
    from_queue.update(s for s in started if isinstance(s, str))
    busy: dict[str, int] = {}
    for f in (board / "sessions").glob("*.json"):
        try:
            s = json.loads(f.read_text(encoding="utf-8"))
            path = (s.get("repo") or {}).get("root") or s["cwd"]
            sid = s.get("sessionId") or f.stem
            if not s.get("workItem") or s.get("plan") or sid in from_queue or f.stem in from_queue:
                continue
            if slot_free(s, 0, now, idle_ms):
                continue
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue  # mid-write or malformed
        if not isinstance(path, str) or not os.path.isabs(path):
            continue
        busy[key(path)] = busy.get(key(path), 0) + 1
    return busy


def newest_machine(board: Path, now: int) -> dict | None:
    """The newest machine memory sample any session wrote, or None if none is fresh."""
    best = None
    for f in (board / "sessions").glob("*.json"):
        try:
            if now - f.stat().st_mtime * 1000 > MACHINE_STALE_MS:
                continue
            m = json.loads(f.read_text(encoding="utf-8")).get("machine")
            if isinstance(m, dict) and isinstance(m.get("at"), (int, float)) and (best is None or m["at"] > best["at"]):
                best = m
        except (OSError, ValueError, AttributeError):
            continue  # mid-write or malformed
    return best if best and now - best["at"] <= MACHINE_STALE_MS else None


def memory_hold(machine: dict | None, held: bool) -> str | None:
    """Why memory pressure holds the queue, or None. `held` says it held on the
    last tick, which lowers the bar to the release thresholds."""
    try:
        ram = 100 * machine["ramMb"] / machine["ramTotalMb"]
        commit = 100 * machine["commitMb"] / machine["commitLimitMb"]
    except (TypeError, KeyError, ZeroDivisionError):
        return None  # no fresh sample: never hold on a reading we don't have
    ram_at, commit_at = (RAM_RELEASE, COMMIT_RELEASE) if held else (RAM_HOLD, COMMIT_HOLD)
    over = []
    if ram >= ram_at:
        over.append(f"RAM {ram:.0f}%")
    if commit >= commit_at:
        over.append(f"commit {commit:.0f}%")
    return "memory " + ", ".join(over) if over else None


def advance(queue: dict, boards: dict, now: int, idle_ms: int, max_sessions: int, hold: bool = False,
            outside: dict[str, int] | None = None) -> list[dict]:
    """Frees the slots of running items whose sessions are finished, then marks
    queued items running, in order, while there's room and no `hold`. Returns
    the items to start; the caller starts them, and marks one failed if that fails.

    `boards` maps a session id to its status file, for the running items' sessions.
    `outside` counts, by project key, sessions outside the queue that hold a slot
    (`outside_sessions`). They count against a project's limit like running
    items, and against `max_sessions` only in projects with queued or running
    items, so sessions in repos the queue doesn't touch never hold it up.
    """
    outside = outside or {}
    for item in queue["items"]:
        if item["state"] != "running":
            continue
        reason = slot_free(boards.get(item["sessionId"]), item["startedAt"], now, idle_ms)
        if reason:
            item.update(state="finished", endedAt=now, endedBy=reason)
    running = [i for i in queue["items"] if i["state"] == "running"]
    in_queue = {key(i["cwd"]) for i in queue["items"] if i["state"] in ("queued", "running")}
    others = sum(n for k, n in outside.items() if k in in_queue)
    starting = []
    for item in queue["items"]:
        if hold or item["state"] != "queued" or len(running) + others >= max_sessions:
            continue
        here = outside.get(key(item["cwd"]), 0) + sum(1 for i in running if key(i["cwd"]) == key(item["cwd"]))
        if here >= queue["limits"].get(key(item["cwd"]), 1):
            continue
        item.update(state="running", startedAt=now, sessionId=str(uuid.uuid4()))
        running.append(item)
        starting.append(item)
    return starting


def trim(queue: dict) -> None:
    """Keeps every open item and the newest of the rest."""
    ended = sorted((i for i in queue["items"] if i["state"] not in ("queued", "running")),
                   key=lambda i: i.get("endedAt") or 0)
    dropped = ended[:max(0, len(ended) - KEEP_ENDED)]
    drop = {id(i) for i in dropped}
    started = [s for s in queue.get("started", []) if isinstance(s, str)]
    started += [i["sessionId"] for i in dropped if isinstance(i.get("sessionId"), str)]
    queue["items"] = [i for i in queue["items"] if id(i) not in drop]
    if started:
        queue["started"] = started[-KEEP_STARTED:]


def child_env(environ=os.environ) -> dict:
    """This environment minus what marks a process as running inside Claude Code,
    for when the server itself was started from a session. Such a server also
    has the NO_COLOR=1 that Claude Code's shell tool sets, which would start
    every session without colors."""
    from_session = "CLAUDECODE" in environ
    return {k: v for k, v in environ.items()
            if not (k == "CLAUDECODE" or k.startswith("CLAUDE_CODE_") or (from_session and k == "NO_COLOR"))}


PROJECT_AFFIXES = re.compile(r"^(?:[A-Za-z]+\.)?(.+?)(?:\.(?:API|Api|App|WebApp))?$")


def project_label(cwd: str) -> str:
    """A short project name for a tab: the folder without an org prefix or an
    API/App suffix, so Mio.SupplyChainFulfilment.API reads SupplyChainFulfilment."""
    name = Path(cwd).name
    m = PROJECT_AFFIXES.match(name) if "." in name else None
    return (m.group(1) if m else name) or name


def session_name(cwd: str, prompt: str) -> str:
    """What a started session is called, which Claude Code also makes the
    terminal tab's title: what it does, its work item and the project.
    `deliver #32259` in Mio.SupplyChainFulfilment.API is
    "Deliver #32259 · SupplyChainFulfilment". An empty prompt gets no name."""
    if not prompt.strip():
        return ""
    role = prompt.strip().lstrip("/").split()[0].capitalize()
    item = re.search(r"#?\b(\d{3,7})\b", prompt)
    return f"{role}{f' #{item.group(1)}' if item else ''} · {project_label(cwd)}"


def launch_command(claude: str, cwd: str, prompt: str, session_id: str, wt: str | None, profile: str = "") -> list[str]:
    """The command that opens a session; an empty prompt opens an empty one.

    Without `profile` Windows Terminal gives the tab claude.exe's icon, which is
    the plain console one; with it, the tab takes that profile's icon.
    """
    if wt:
        # wt splits its command line on ';' into several commands.
        prompt = prompt.replace(";", "\\;")
    args = [claude, "--session-id", session_id, *([prompt] if prompt else [])]
    if not wt:
        return args
    return [wt, "-w", "0", "new-tab", *(["-p", profile] if profile else []), "-d", cwd, *args]


def find_wmux(environ=os.environ) -> str | None:
    """wmux.exe where its installer puts it: it isn't on PATH, except as a
    script inside wmux's own terminals."""
    for base in (os.path.join(environ.get("LOCALAPPDATA", ""), "Programs"), environ.get("ProgramFiles", "")):
        exe = os.path.join(base, "wmux", "wmux.exe")
        if os.path.isabs(exe) and os.path.isfile(exe):
            return exe
    return None


def find_program(name: str) -> str | None:
    return find_wmux() if name == "wmux" else shutil.which(name)


def find_terminal(names: str, which=find_program) -> str | None:
    """The first of the comma-separated terminals that is installed. wtai is
    Intelligent Terminal's launcher, which takes the same command line as wt;
    wmux is driven through its own CLI (`launch_wmux`)."""
    for name in (n.strip() for n in names.split(",")):
        if name and (path := which(name)):
            return path
    return None


def is_wmux(terminal: str | None) -> bool:
    return bool(terminal) and os.path.basename(terminal).lower() == "wmux.exe"


class WmuxTimeout(OSError):
    """wmux took a request and didn't answer in time, so it may still carry it out: never send it again."""


def wmux(exe: str, *args: str, run=subprocess.run) -> dict:
    """Runs one command of wmux's CLI and returns its JSON answer; raises OSError if it fails.

    The CLI is a Node script beside wmux.exe, which runs it itself, so Node
    needn't be installed. The WMUX_* variables are dropped, or a server started
    inside a wmux terminal would act for that terminal.
    """
    cli = os.path.join(os.path.dirname(exe), "resources", "cli", "wmux.js")
    env = {k: v for k, v in os.environ.items() if not k.startswith("WMUX_")}
    try:
        out = run([exe, cli, *args], env={**env, "ELECTRON_RUN_AS_NODE": "1", "WMUX_RPC_TIMEOUT_MS": str(WMUX_ANSWER_S * 1000)},
                  capture_output=True, timeout=WMUX_ANSWER_S + 10, stdin=subprocess.DEVNULL,
                  creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired as e:
        raise WmuxTimeout(f"wmux {args[0]} didn't answer") from e
    text = out.stdout.decode("utf-8", "replace").strip()
    if out.returncode:
        error = out.stderr.decode("utf-8", "replace").strip() or text or "failed"
        raise (WmuxTimeout if "timed out after" in error else OSError)(f"wmux {args[0]}: {error}")
    try:
        answer = json.loads(text)
    except ValueError:
        return {}  # ping answers "pong"
    return answer if isinstance(answer, dict) else {}


def show_wmux(exe: str) -> None:
    """Starts wmux, or brings its window forward if it already runs. Through
    Explorer, so that it, and every terminal in it, gets the user's own
    environment rather than this server's."""
    subprocess.Popen(["explorer.exe", exe], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def new_wmux_workspace(exe: str, title: str, cwd: str, cli=wmux, show=show_wmux) -> str:
    """Opens a workspace, a row in wmux's sidebar, and returns its id; starts wmux first if it isn't running."""
    try:
        cli(exe, "ping")
    except OSError:
        show(exe)
    deadline = time.monotonic() + WMUX_START_S
    while True:
        # Until its window has loaded, wmux refuses or answers without an id, and has opened nothing.
        try:
            workspace = cli(exe, "new-workspace", "--title", title, "--cwd", cwd, "--panes", "1").get("workspaceId")
            if workspace:
                return workspace
            error = "no workspace was opened"
        except WmuxTimeout:
            raise
        except OSError as e:
            error = str(e)
        if time.monotonic() >= deadline:
            raise OSError(f"wmux didn't come up: {error}")
        time.sleep(1)


def wmux_line(claude: str, prompt: str, session_id: str, name: str = "") -> str:
    """The PowerShell line a wmux terminal runs to start a session.

    wmux tells that a terminal runs Claude from the line's first word, so a path
    that needs no quotes gets none. A session that ends normally closes its
    terminal, as a Windows Terminal tab does; one that fails leaves its error up.
    """
    def quote(s: str) -> str:
        # PowerShell takes typographic single quotes for plain ones. A line break would end the line.
        return "'" + re.sub("(['\u2018-\u201b])", r"\1\1", re.sub(r"\s*[\r\n]+\s*", " ", s)) + "'"

    program = claude if re.fullmatch(r"[\w:\\.-]+", claude) else f"& {quote(claude)}"
    args = ["--session-id", session_id, *(["-n", name] if name else []), *([prompt] if prompt else [])]
    return (f"{program} {' '.join(quote(a) for a in args)}; "
            "if ($LASTEXITCODE -eq 0) { wmux close-surface $env:WMUX_SURFACE_ID }")


def launch_wmux(exe: str, claude: str, cwd: str, prompt: str, session_id: str, cli=wmux, show=show_wmux) -> None:
    """Opens a session in a wmux workspace of its own. A queued one stays in the
    background; an empty one, which someone just asked for, comes to the front."""
    name = session_name(cwd, prompt)
    workspace = new_wmux_workspace(exe, name or project_label(cwd), cwd, cli, show)
    try:
        surface = cli(exe, "agent", "spawn", "--workspace", workspace, "--cwd", cwd, "--label", "Claude",
                      "--replace-tab", "--cmd", wmux_line(claude, prompt, session_id, name)).get("surfaceId")
    except OSError:
        try:
            cli(exe, "close-workspace", workspace)
        except OSError:
            pass  # the first error says more
        raise
    if surface and not prompt:
        try:
            focus_wmux(exe, surface, cli, show)
        except OSError:
            pass  # the session runs; only its window stayed behind


def focus_wmux(exe: str, surface: str, cli=wmux, show=show_wmux) -> None:
    workspace = cli(exe, "current-workspace", "--surface", surface).get("id")
    if not workspace:
        raise OSError("that terminal is no longer open in wmux")
    cli(exe, "select-workspace", workspace)
    cli(exe, "focus-surface", surface)
    show(exe)


def focus(surface: str) -> None:
    exe = find_wmux()
    if not exe:
        raise FileNotFoundError("wmux is not installed")
    focus_wmux(exe, surface)


def launch(cwd: str, prompt: str, session_id: str, wt_profile: str = "", terminal: str = "wt") -> None:
    if os.name != "nt":
        raise NotImplementedError("starting a session is only implemented on Windows")
    claude = shutil.which("claude")
    if not claude:
        raise FileNotFoundError("claude is not on PATH")
    found = find_terminal(terminal)
    if is_wmux(found):
        return launch_wmux(found, claude, cwd, prompt, session_id)
    cmd = launch_command(claude, cwd, prompt, session_id, found, wt_profile)
    flags = subprocess.CREATE_NEW_CONSOLE | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(cmd, cwd=cwd, env=child_env(), creationflags=flags,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class Queue:
    """The queue in <board>/queue.json, changed under one lock."""

    def __init__(self, board: Path, prompt: str, idle_ms: int, max_sessions: int, start=launch, focus=focus):
        self.board = board
        self.path = board / "queue.json"
        self.prompt = prompt
        self.idle_ms = idle_ms
        self.max_sessions = max_sessions
        self.start = start
        self.focus = focus
        self.lock = threading.Lock()
        self.held: str | None = None  # why memory pressure holds new starts
        self.busy: dict[str, int] = {}  # outside sessions holding slots, by project key, as of the last step

    def load(self) -> dict:
        try:
            q = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(q, dict) and isinstance(q.get("items"), list) and isinstance(q.get("limits"), dict):
                return q
        except (OSError, ValueError):
            pass
        return {"limits": {}, "items": []}

    def save(self, q: dict) -> None:
        trim(q)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(q, indent=1), encoding="utf-8")
        for attempt in range(10):
            try:
                os.replace(tmp, self.path)
                return
            except PermissionError:
                # On Windows a scanner or reader that has either file open for a
                # moment makes the rename fail; it frees it within milliseconds.
                if attempt == 9:
                    tmp.unlink(missing_ok=True)
                    raise
                time.sleep(0.05)

    def read_board(self, session_id: str) -> dict | None:
        try:
            board = json.loads((self.board / "sessions" / f"{session_id}.json").read_text(encoding="utf-8"))
            return board if isinstance(board, dict) else None
        except (OSError, ValueError):
            return None  # not written yet, or mid-write

    def step(self, q: dict) -> None:
        """Advances `q` and starts what may start; call it with the lock held."""
        boards = {i["sessionId"]: self.read_board(i["sessionId"]) for i in q["items"] if i["state"] == "running"}
        now = int(time.time() * 1000)
        self.held = memory_hold(newest_machine(self.board, now), self.held is not None)
        live = {k: v for k, v in boards.items() if v is not None}
        self.busy = outside_sessions(self.board, q["items"], now, self.idle_ms, q.get("started", []))
        for item in advance(q, live, now, self.idle_ms, self.max_sessions, hold=self.held is not None, outside=self.busy):
            prompt = self.prompt.replace("{id}", item["workItem"])
            try:
                self.start(item["cwd"], prompt, item["sessionId"])
            except (OSError, NotImplementedError) as e:
                item.update(state="failed", endedAt=now, error=str(e))

    def tick(self) -> None:
        with self.lock:
            q = self.load()
            before = json.dumps(q)
            self.step(q)
            if json.dumps(q) != before:
                self.save(q)

    def view(self, projects: list[dict]) -> dict:
        with self.lock:
            q = self.load()
            busy = self.busy  # from the last tick, so a poll doesn't read every status file
        return {
            "prompt": self.prompt,
            "maxSessions": self.max_sessions,
            "held": self.held,
            "projects": [{**p, "max": q["limits"].get(key(p["path"]), 1), "busy": busy.get(key(p["path"]), 0)}
                         for p in projects],
            "items": q["items"],
        }

    def act(self, body, projects: list[dict]) -> dict:
        """Applies one POST and returns the item it touched; raises ValueError
        for a bad or impossible request."""
        action = body.get("action") if isinstance(body, dict) else None
        now = int(time.time() * 1000)
        if action == "open":
            # Not a queue item, so it needs neither the lock nor a slot.
            project = check_folder(body, projects)
            session_id = str(uuid.uuid4())
            try:
                self.start(project["path"], "", session_id)
            except (OSError, NotImplementedError) as e:
                raise ValueError(str(e)) from e
            return {"sessionId": session_id, "cwd": project["path"], "name": project["name"], "startedAt": now}
        if action == "focus":
            session_id = body.get("sessionId")
            if not isinstance(session_id, str) or not SESSION_ID.match(session_id):
                raise ValueError("sessionId must be a session id")
            surface = (self.read_board(session_id) or {}).get("wmux")
            if not isinstance(surface, str) or not WMUX_SURFACE.match(surface):
                raise ValueError("that session doesn't run in wmux")
            try:
                self.focus(surface)
            except OSError as e:
                raise ValueError(str(e)) from e
            return {"sessionId": session_id}
        with self.lock:
            q = self.load()
            item = {}
            if action == "add":
                work_item, cwd = check_launch(body, projects)
                if any(i["workItem"] == work_item and key(i["cwd"]) == key(cwd) and i["state"] in ("queued", "running")
                       for i in q["items"]):
                    raise ValueError(f"#{work_item} is already queued or running there")
                name = next(p["name"] for p in projects if p["path"] == cwd)
                item = {"id": uuid.uuid4().hex[:12], "workItem": work_item, "cwd": cwd, "name": name,
                        "state": "queued", "queuedAt": now}
                q["items"].append(item)
            elif action == "orchestrate":
                project = check_folder(body, projects)
                last = q.setdefault("orchestrated", {})
                since = now - last.get(key(project["path"]), 0)
                if since < ORCHESTRATE_MS:
                    raise ValueError(f"an orchestrator was started in {project['name']} {since // 1000} s ago")
                session_id = str(uuid.uuid4())
                try:
                    self.start(project["path"], ORCHESTRATE_PROMPT, session_id)
                except (OSError, NotImplementedError) as e:
                    raise ValueError(str(e)) from e
                last[key(project["path"])] = now
                item = {"sessionId": session_id, "cwd": project["path"], "name": project["name"], "startedAt": now}
            elif action == "limit":
                project = check_project(body, projects)
                q["limits"][key(project["path"])] = check_max(body)
            elif action in ("cancel", "first", "release"):
                item_id = check_id(body)
                found = next((i for i in q["items"] if i["id"] == item_id), None)
                wanted = "running" if action == "release" else "queued"
                if not found or found["state"] != wanted:
                    raise ValueError(f"no {wanted} item {item_id}")
                item = found
                if action == "cancel":
                    item.update(state="cancelled", endedAt=now)
                elif action == "release":
                    item.update(state="finished", endedAt=now, endedBy="released")
                else:
                    q["items"].remove(item)
                    q["items"].insert(0, item)
            else:
                raise ValueError("action must be add, cancel, first, release, limit, open, orchestrate or focus")
            self.step(q)
            self.save(q)
            return item


class Handler(SimpleHTTPRequestHandler):
    board: Path
    port: int
    queue: Queue
    log_ok: bool = True  # log requests that succeeded, not only errors and queue actions

    def log_request(self, code="-", size="-"):
        if self.log_ok or not isinstance(code, int) or code >= 400:
            super().log_request(code, size)

    def send_json(self, status: int, data) -> None:
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_HEAD(self):
        refused = local_host(self.headers, self.port)
        if refused:
            return self.send_json(403, {"error": refused})
        super().do_HEAD()

    def do_GET(self):
        refused = local_host(self.headers, self.port)
        if refused:
            return self.send_json(403, {"error": refused})
        path = self.path.split("?")[0]
        if path == "/api/queue":
            return self.send_json(200, self.queue.view(known_projects(self.board)))
        if path in ("/sandboxed/", "/remote/") and not (self.board / path.strip("/")).is_dir():
            # The page asks every 2 s and most boards have neither: answer 404 without logging it.
            self.send_response_only(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path in ("/", "/index.html") and PAGE.is_file():
            body = PAGE.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return self.wfile.write(body)
        super().do_GET()

    def do_POST(self):
        if self.path.split("?")[0] != "/api/queue":
            return self.send_json(404, {"error": "not found"})
        refused = same_origin(self.headers, self.port)
        if refused:
            return self.send_json(403, {"error": refused})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(min(length, 4096)) or b"null")
            item = self.queue.act(body, known_projects(self.board))
        except ValueError as e:
            return self.send_json(400, {"error": str(e)})
        self.log_message("queue %s %s", body.get("action"), json.dumps(item))
        self.send_json(200, item)


LOG_MAX = 1_000_000  # bytes; server.log plus server.log.1 never pass twice this


class CappedLog:
    """A line-buffered text log that moves itself to <name>.1 when it reaches
    max_bytes, so only the newest 2 x max_bytes or so are kept. If the move
    fails (server.log.1 open in another program), it starts the log over."""

    def __init__(self, path: Path, max_bytes: int = LOG_MAX):
        self.path, self.max_bytes = path, max_bytes
        self.lock = threading.Lock()
        try:
            self.size = path.stat().st_size
        except OSError:
            self.size = 0
        self.file = open(path, "a", encoding="utf-8", newline="\n", buffering=1)
        if self.size >= max_bytes:
            self.rotate()

    def rotate(self) -> None:
        self.file.close()
        try:
            os.replace(self.path, self.path.with_suffix(".log.1"))
            mode = "a"
        except OSError:
            mode = "w"
        self.file = open(self.path, mode, encoding="utf-8", newline="\n", buffering=1)
        self.size = 0

    def write(self, s: str) -> int:
        with self.lock:
            n = self.file.write(s)
            self.size += len(s.encode("utf-8", "replace"))
            if self.size >= self.max_bytes:
                self.rotate()
        return n

    def flush(self) -> None:
        with self.lock:
            self.file.flush()

    def close(self) -> None:
        with self.lock:
            self.file.close()


def log_path(board: Path) -> Path:
    """Beside the board folder, not in it, so the server never serves the log."""
    return board.with_name(board.name + "-server.log")


def log_to_file(board: Path) -> bool:
    """Under pythonw.exe there is no console and sys.stderr is None, so
    http.server's request log would raise; log to log_path(board) instead,
    capped by CappedLog. If that can't be opened, log to the temp folder, and
    failing that nowhere, so the server still starts. Returns whether it did."""
    if sys.stdout is not None and sys.stderr is not None:
        return False
    try:
        log = CappedLog(log_path(board))
    except OSError:
        try:
            log = CappedLog(Path(tempfile.gettempdir()) / "session-board-server.log")
        except OSError:
            log = open(os.devnull, "w", encoding="utf-8")
    sys.stdout = sys.stdout or log
    sys.stderr = sys.stderr or log
    return True


def run_queue(queue: Queue) -> None:
    while True:
        try:
            queue.tick()
        except Exception as e:  # keep the queue going: the next tick tries again
            print(f"queue: {e!r}", file=sys.stderr, flush=True)
        time.sleep(TICK_S)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--dir", type=Path, default=default_board_dir(), help="the board folder")
    # The '#' lets the tile show the work item from the first prompt, before a skill runs.
    ap.add_argument("--prompt", default="deliver #{id}",
                    help="what a new session is started with; {id} is the work item number")
    ap.add_argument("--max-sessions", type=int, default=4, help="queued work items running at once, all projects together")
    ap.add_argument("--idle-minutes", type=float, default=15,
                    help="a queued session idle this long, with nothing in the background, frees its slot")
    ap.add_argument("--wt-profile", default="PowerShell",
                    help='the Windows Terminal profile a new tab takes its icon and colors from; "" for none')
    ap.add_argument("--terminal", default="wtai,wt",
                    help="terminals to open a new tab in, first one installed wins: wtai is Intelligent Terminal, "
                         "wt is Windows Terminal, wmux is wmux; none found opens a console window")
    # Find the log first, so that under pythonw.exe an argument error reaches it too.
    pre = argparse.ArgumentParser(add_help=False)
    pre.add_argument("--dir", type=Path, default=default_board_dir())
    try:
        board = pre.parse_known_args()[0].dir.resolve()
    except SystemExit:
        board = default_board_dir().resolve()
    to_file = log_to_file(board)
    args = ap.parse_args()
    if "{id}" not in args.prompt:
        sys.exit("--prompt must contain {id}")
    board = args.dir.resolve()
    board.mkdir(parents=True, exist_ok=True)
    queue = Queue(board, args.prompt, int(args.idle_minutes * 60_000), args.max_sessions,
                  start=partial(launch, wt_profile=args.wt_profile, terminal=args.terminal))
    handler = type("BoardHandler", (Handler,), {"board": board, "port": args.port, "queue": queue,
                                             "log_ok": not to_file})
    try:
        server = Server(("127.0.0.1", args.port), partial(handler, directory=str(board)))
    except OSError as e:
        sys.exit(f"Can't listen on 127.0.0.1:{args.port} ({e.strerror}). Is another server, "
                 f"such as python -m http.server, still running on it?")
    print(f"Serving {board} at http://127.0.0.1:{args.port}/", flush=True)
    threading.Thread(target=run_queue, args=(queue,), daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
