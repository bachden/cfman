import { createHash } from "node:crypto";

// Everything that makes up an installed command agent: the program for each
// platform and the service definition that keeps it running. The enrollment
// installer and the upgrade scripts are both built from here, so an upgraded
// machine ends up exactly like a newly enrolled one.

// Expects $taskName and $agentScript.
export const WINDOWS_AGENT_TASK = `  $taskAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \`"$agentScript\`""
  # The repeating trigger brings the agent back if anything stops it between boots;
  # IgnoreNew below makes it a no-op while the agent is running.
  $taskTrigger = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650))
  )
  $taskPrincipal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  # Task Scheduler defaults stop a task when a laptop is unplugged and refuse to start it on battery.
  $taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Days 3650)
  Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $taskTrigger -Principal $taskPrincipal -Settings $taskSettings -Force | Out-Null
`;

// Defines a function that expects PYTHON_BIN, AGENT_SCRIPT and OS_NAME.
export const UNIX_AGENT_SERVICE = `write_agent_service() {
  if [ "$OS_NAME" = "linux" ]; then
  cat > /etc/systemd/system/cfman-command-agent.service <<EOF
[Unit]
Description=CFMan command agent
After=network.target
StartLimitIntervalSec=0
[Service]
Type=simple
ExecStart=$PYTHON_BIN $AGENT_SCRIPT
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
  else
  cat > /Library/LaunchDaemons/cfman.command-agent.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>cfman.command-agent</string>
<key>ProgramArguments</key><array><string>$PYTHON_BIN</string><string>$AGENT_SCRIPT</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>/var/log/cfman-command-agent.log</string>
<key>StandardErrorPath</key><string>/var/log/cfman-command-agent.error.log</string>
</dict></plist>
EOF
  fi
}
`;

function unixProgram(agentToken: string, version: string): string {
  return `#!/usr/bin/env python3
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = "${agentToken}"
VERSION = "${version}"
USER_AGENT = "cfman-command-agent/1.0"
MAX_SCRIPT_BYTES = 65536
PORT = 47831
TASK_DIRECTORY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "command-executions")
TASKS = {}
TASKS_LOCK = threading.Lock()
os.makedirs(TASK_DIRECTORY, exist_ok=True)

def task_path(task_id):
    return os.path.join(TASK_DIRECTORY, task_id + ".json")

def write_task_state(task, status, process_id=None):
    payload = {
        "taskId": task["task_id"],
        "executionId": task["execution_id"],
        "processId": process_id,
        "status": status,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    }
    temporary = task_path(task["task_id"]) + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    os.replace(temporary, task_path(task["task_id"]))

def post_json(url, payload, timeout=10, attempts=3):
    if not isinstance(url, str) or not url:
        return False
    body = json.dumps(payload).encode("utf-8")
    last_error = None
    for attempt in range(attempts):
        try:
            callback = urllib.request.Request(url, data=body, headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": USER_AGENT
            }, method="POST")
            with urllib.request.urlopen(callback, timeout=timeout) as response:
                response.read()
            return True
        except Exception as error:
            last_error = error
            if attempt + 1 < attempts:
                time.sleep(1 if timeout <= 5 else 2)
    print("Command agent callback failed: {}".format(last_error), file=sys.stderr, flush=True)
    return False

def run_execution(request_payload, task):
    started = time.monotonic()
    process = None
    report_token = request_payload.get("reportToken")
    timeout_ms = max(1000, min(int(request_payload.get("timeoutMs", 60000)), 300000))
    stdout_lines = deque(maxlen=2000)
    stderr_lines = deque(maxlen=2000)
    sequence_lock = threading.Lock()
    sequence = [0]
    log_queue = queue.Queue(maxsize=10000)

    def next_sequence():
        with sequence_lock:
            value = sequence[0]
            sequence[0] += 1
            return value

    def report_worker():
        while True:
            item = log_queue.get()
            if item is None:
                log_queue.task_done()
                return
            stream_name, line, item_sequence = item
            post_json(request_payload.get("logUrl"), {
                "token": report_token,
                "stream": stream_name,
                "line": line[:4000],
                "sequence": item_sequence
            }, timeout=5)
            log_queue.task_done()

    def read_stream(pipe, stream_name, collected):
        try:
            for raw_line in iter(pipe.readline, ""):
                line = raw_line.rstrip("\\r\\n")
                collected.append(line)
                log_queue.put((stream_name, line, next_sequence()))
        finally:
            pipe.close()

    reporter = threading.Thread(target=report_worker, daemon=True)
    reporter.start()
    cancelled = task["cancelled"].is_set()
    timed_out = False
    try:
        if not cancelled:
            process = subprocess.Popen(
                ["/bin/sh", "-lc", request_payload["script"]],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                start_new_session=True
            )
            with TASKS_LOCK:
                task["process"] = process
                task["process_id"] = process.pid
                task["status"] = "running"
                cancelled = task["cancelled"].is_set()
                write_task_state(task, "running", process.pid)
            post_json(request_payload.get("startUrl"), {
                "token": report_token,
                "taskId": task["task_id"],
                "processId": process.pid
            })
            if cancelled:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except Exception:
                    process.kill()
            stdout_reader = threading.Thread(target=read_stream, args=(process.stdout, "stdout", stdout_lines), daemon=True)
            stderr_reader = threading.Thread(target=read_stream, args=(process.stderr, "stderr", stderr_lines), daemon=True)
            stdout_reader.start()
            stderr_reader.start()
            try:
                process.wait(timeout=timeout_ms / 1000)
            except subprocess.TimeoutExpired:
                timed_out = True
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except Exception:
                    process.kill()
                process.wait()
            stdout_reader.join(timeout=10)
            stderr_reader.join(timeout=10)
            cancelled = task["cancelled"].is_set()
    except Exception as error:
        stderr_lines.append(str(error)[:2000])

    log_queue.put(None)
    reporter.join(timeout=30)
    stdout = "\\n".join(stdout_lines)[-20000:]
    stderr = "\\n".join(stderr_lines)[-20000:]
    status = "cancelled" if cancelled else "timed_out" if timed_out else "succeeded" if process is not None and process.returncode == 0 else "failed"
    result_payload = {
        "token": report_token,
        "status": status,
        "success": status == "succeeded",
        "exitCode": None if process is None or status in ("cancelled", "timed_out") else process.returncode,
        "stdout": stdout,
        "stderr": stderr,
        "durationMs": round((time.monotonic() - started) * 1000)
    }
    if status == "cancelled":
        result_payload["error"] = "Script cancelled"
    elif status == "timed_out":
        result_payload["error"] = "Script timed out"
    elif process is None:
        result_payload["error"] = stderr or "Unable to start script"
    post_json(request_payload.get("reportUrl"), result_payload)
    write_task_state(task, status, process.pid if process is not None else None)
    with TASKS_LOCK:
        TASKS.pop(task["task_id"], None)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def respond(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.endswith("/health") and self.headers.get("X-Cloudflare-Man-Agent-Token") == TOKEN:
            self.respond(200, {"ready": True, "version": VERSION})
        elif self.path.endswith("/health"):
            self.respond(401, {"error": "Invalid command agent token"})
        else:
            self.respond(404, {"error": "Not found"})

    def do_POST(self):
        if self.headers.get("X-Cloudflare-Man-Agent-Token") != TOKEN:
            self.respond(401, {"error": "Invalid command agent token"})
            return
        try:
            path = self.path.split("?", 1)[0].rstrip("/")
            if path.endswith("/cancel") and "/executions/" in path:
                task_id = path.split("/")[-2]
                try:
                    uuid.UUID(task_id)
                except ValueError:
                    self.respond(400, {"error": "Invalid execution task ID"})
                    return
                with TASKS_LOCK:
                    task = TASKS.get(task_id)
                    if task is not None:
                        task["cancelled"].set()
                        task["status"] = "cancelling"
                        process = task.get("process")
                        write_task_state(task, "cancelling", task.get("process_id"))
                    else:
                        process = None
                if task is None:
                    try:
                        with open(task_path(task_id), "r", encoding="utf-8") as handle:
                            previous = json.load(handle)
                        if previous.get("status") in ("succeeded", "failed", "timed_out", "cancelled"):
                            self.respond(409, {"error": "Execution already finished", "taskId": task_id})
                            return
                    except (FileNotFoundError, ValueError):
                        pass
                    self.respond(404, {"error": "Execution task not found"})
                    return
                if process is not None:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except Exception:
                        try:
                            process.kill()
                        except Exception:
                            pass
                self.respond(202, {"accepted": True, "taskId": task_id, "status": "cancelling"})
                return
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_SCRIPT_BYTES + 4096:
                self.respond(413, {"error": "Request is too large"})
                return
            request_payload = json.loads(self.rfile.read(length).decode("utf-8"))
            script = request_payload.get("script")
            execution_id = request_payload.get("executionId")
            if not isinstance(script, str) or not script.strip():
                self.respond(400, {"error": "A script is required"})
                return
            if len(script.encode("utf-8")) > MAX_SCRIPT_BYTES:
                self.respond(413, {"error": "Script is too large"})
                return
            try:
                task_id = str(uuid.UUID(str(execution_id)))
            except ValueError:
                self.respond(400, {"error": "A valid executionId is required"})
                return
            task = {
                "task_id": task_id,
                "execution_id": task_id,
                "process": None,
                "process_id": None,
                "status": "scheduled",
                "cancelled": threading.Event()
            }
            with TASKS_LOCK:
                if task_id in TASKS or os.path.exists(task_path(task_id)):
                    self.respond(409, {"error": "Execution task is already scheduled", "taskId": task_id})
                    return
                TASKS[task_id] = task
                write_task_state(task, "scheduled")
            worker = threading.Thread(target=run_execution, args=(request_payload, task), daemon=True)
            worker.start()
            self.respond(202, {"scheduled": True, "executionId": task_id, "taskId": task_id})
        except Exception as error:
            self.respond(400, {"error": str(error)[:2000]})

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
`;
}

function windowsProgram(agentToken: string, version: string): string {
  return `param([string]$WorkerPayloadPath)
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
$Token = "${agentToken}"
$Version = "${version}"
$Port = 47831
$TaskDirectory = Join-Path (Split-Path -Parent $PSCommandPath) "command-executions"
New-Item -ItemType Directory -Path $TaskDirectory -Force | Out-Null

function Get-TaskStatePath([string]$TaskId) {
  return Join-Path $TaskDirectory "$TaskId.json"
}

function Get-WorkerProcessPath([string]$TaskId) {
  return Join-Path $TaskDirectory "$TaskId.worker.pid"
}

function Write-TaskState([string]$TaskId, [string]$ExecutionId, [string]$Status, $WorkerProcessId, $ProcessId) {
  $path = Get-TaskStatePath $TaskId
  $temporary = "$path.$PID.tmp"
  @{
    taskId = $TaskId
    executionId = $ExecutionId
    workerProcessId = $WorkerProcessId
    processId = $ProcessId
    status = $Status
    updatedAt = [DateTimeOffset]::UtcNow.ToString("o")
  } | ConvertTo-Json -Compress | Set-Content -Path $temporary -Encoding UTF8
  Move-Item -Path $temporary -Destination $path -Force
}

function Send-JsonCallback([string]$Url, $Payload, [int]$TimeoutSeconds = 10) {
  if ([string]::IsNullOrWhiteSpace($Url)) { return }
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      Invoke-RestMethod -Method Post -Uri $Url -ContentType "application/json" -Body ($Payload | ConvertTo-Json -Compress -Depth 5) -TimeoutSec $TimeoutSeconds | Out-Null
      return
    } catch {
      if ($attempt -lt 3) { Start-Sleep -Seconds $(if ($TimeoutSeconds -le 5) { 1 } else { 2 }) }
    }
  }
}

function Send-JsonResponse($Context, [int]$StatusCode, $Payload) {
  $json = $Payload | ConvertTo-Json -Compress -Depth 5
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $Context.Response.StatusCode = $StatusCode
  $Context.Response.ContentType = "application/json"
  $Context.Response.ContentLength64 = $bytes.Length
  $Context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $Context.Response.Close()
}

function Send-ExecutionLogLine([string]$Url, [string]$ReportToken, [string]$Stream, [string]$Line, [int]$Sequence) {
  if ([string]::IsNullOrWhiteSpace($Url) -or [string]::IsNullOrWhiteSpace($ReportToken)) { return }
  $payload = @{ token = $ReportToken; stream = $Stream; line = $Line.Substring(0, [Math]::Min($Line.Length, 4000)); sequence = $Sequence } | ConvertTo-Json -Compress
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      Invoke-RestMethod -Method Post -Uri $Url -ContentType "application/json" -Body $payload -TimeoutSec 5 | Out-Null
      return
    } catch {
      if ($attempt -lt 3) { Start-Sleep -Seconds 1 }
    }
  }
}

function Invoke-ExecutionWorker([string]$PayloadPath) {
  $request = Get-Content -Path $PayloadPath -Raw | ConvertFrom-Json
  $taskId = ([Guid]([string]$request.executionId)).ToString()
  Write-TaskState $taskId $taskId "scheduled" $PID $null
  $started = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $timeoutMs = [Math]::Min([Math]::Max([int]$request.timeoutMs, 1000), 300000)
  $script = [string]$request.script
  $executionLogUrl = [string]$request.logUrl
  $executionReportToken = [string]$request.reportToken
  $process = $null
  $stdoutBuilder = New-Object Text.StringBuilder
  $stderrBuilder = New-Object Text.StringBuilder
  $timedOut = $false
  try {
    $outputPreamble = "try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}\`n"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($outputPreamble + $script))
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = "powershell.exe"
    $psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded"
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $psi
    [void]$process.Start()
    Write-TaskState $taskId $taskId "running" $PID $process.Id
    Send-JsonCallback ([string]$request.startUrl) @{ token = $executionReportToken; taskId = $taskId; processId = $process.Id }

    $stdoutTask = $process.StandardOutput.ReadLineAsync()
    $stderrTask = $process.StandardError.ReadLineAsync()
    $stdoutDone = $false
    $stderrDone = $false
    $sequence = 0
    while (-not ($process.HasExited -and $stdoutDone -and $stderrDone)) {
      if (-not $stdoutDone -and $stdoutTask.IsCompleted) {
        $line = $stdoutTask.Result
        if ($null -eq $line) { $stdoutDone = $true } else {
          if ($stdoutBuilder.Length -gt 0) { [void]$stdoutBuilder.Append("\`n") }
          [void]$stdoutBuilder.Append($line)
          Send-ExecutionLogLine $executionLogUrl $executionReportToken "stdout" $line $sequence
          $sequence++
          $stdoutTask = $process.StandardOutput.ReadLineAsync()
        }
      }
      if (-not $stderrDone -and $stderrTask.IsCompleted) {
        $line = $stderrTask.Result
        if ($null -eq $line) { $stderrDone = $true } else {
          if ($stderrBuilder.Length -gt 0) { [void]$stderrBuilder.Append("\`n") }
          [void]$stderrBuilder.Append($line)
          Send-ExecutionLogLine $executionLogUrl $executionReportToken "stderr" $line $sequence
          $sequence++
          $stderrTask = $process.StandardError.ReadLineAsync()
        }
      }
      if (-not $process.HasExited -and ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $started) -ge $timeoutMs) {
        $timedOut = $true
        & taskkill.exe /PID $process.Id /T /F 2>&1 | Out-Null
      }
      Start-Sleep -Milliseconds 25
    }
    $process.WaitForExit()
  } catch {
    [void]$stderrBuilder.Append($_.Exception.Message)
  }

  $stdout = $stdoutBuilder.ToString()
  $stderr = $stderrBuilder.ToString()
  if ($stdout.Length -gt 20000) { $stdout = $stdout.Substring($stdout.Length - 20000) }
  if ($stderr.Length -gt 20000) { $stderr = $stderr.Substring($stderr.Length - 20000) }
  $status = if ($timedOut) { "timed_out" } elseif ($process -and $process.ExitCode -eq 0) { "succeeded" } else { "failed" }
  $result = @{
    token = $executionReportToken
    status = $status
    success = ($status -eq "succeeded")
    exitCode = if ($timedOut -or -not $process) { $null } else { $process.ExitCode }
    stdout = $stdout
    stderr = $stderr
    durationMs = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $started)
  }
  if ($timedOut) { $result.error = "Script timed out" }
  elseif (-not $process) { $result.error = if ($stderr) { $stderr } else { "Unable to start script" } }
  Write-TaskState $taskId $taskId $status $PID $(if ($process) { $process.Id } else { $null })
  Send-JsonCallback ([string]$request.reportUrl) $result
  Remove-Item -Path $PayloadPath -Force -ErrorAction SilentlyContinue
  Remove-Item -Path (Get-WorkerProcessPath $taskId) -Force -ErrorAction SilentlyContinue
}

if (-not [string]::IsNullOrWhiteSpace($WorkerPayloadPath)) {
  try { Invoke-ExecutionWorker $WorkerPayloadPath } catch { }
  exit
}

$Listener = New-Object System.Net.HttpListener
$Listener.Prefixes.Add("http://127.0.0.1:$Port/")
$Listener.Start()

while ($true) {
  $context = $Listener.GetContext()
  try {
    $path = $context.Request.Url.AbsolutePath
    if ($context.Request.HttpMethod -eq "GET" -and $path.EndsWith("/health") -and $context.Request.Headers["X-Cloudflare-Man-Agent-Token"] -eq $Token) {
      Send-JsonResponse $context 200 @{ ready = $true; version = $Version }
      continue
    }
    if ($context.Request.HttpMethod -eq "GET" -and $path.EndsWith("/health")) {
      Send-JsonResponse $context 401 @{ error = "Invalid command agent token" }
      continue
    }
    if ($context.Request.HttpMethod -ne "POST") {
      Send-JsonResponse $context 404 @{ error = "Not found" }
      continue
    }
    if ($context.Request.Headers["X-Cloudflare-Man-Agent-Token"] -ne $Token) {
      Send-JsonResponse $context 401 @{ error = "Invalid command agent token" }
      continue
    }
    $cancelMatch = [regex]::Match($path, "/executions/([0-9a-fA-F-]{36})/cancel/?$")
    if ($cancelMatch.Success) {
      $taskId = ([Guid]$cancelMatch.Groups[1].Value).ToString()
      $statePath = Get-TaskStatePath $taskId
      if (-not (Test-Path $statePath)) {
        Send-JsonResponse $context 404 @{ error = "Execution task not found" }
        continue
      }
      $state = Get-Content -Path $statePath -Raw | ConvertFrom-Json
      if (@("succeeded", "failed", "timed_out", "cancelled") -contains [string]$state.status) {
        Send-JsonResponse $context 409 @{ error = "Execution already finished"; taskId = $taskId }
        continue
      }
      $workerProcessId = $state.workerProcessId
      $workerProcessPath = Get-WorkerProcessPath $taskId
      if (-not $workerProcessId -and (Test-Path $workerProcessPath)) {
        $workerProcessId = [int](Get-Content -Path $workerProcessPath -Raw)
      }
      Write-TaskState $taskId $taskId "cancelling" $workerProcessId $state.processId
      if ($workerProcessId) {
        $workerProcessId = [int]$workerProcessId
        & taskkill.exe /PID $workerProcessId /T /F 2>&1 | Out-Null
      }
      Remove-Item -Path (Join-Path $TaskDirectory "$taskId.payload.json") -Force -ErrorAction SilentlyContinue
      Remove-Item -Path $workerProcessPath -Force -ErrorAction SilentlyContinue
      Write-TaskState $taskId $taskId "cancelled" $workerProcessId $state.processId
      Send-JsonResponse $context 202 @{ accepted = $true; taskId = $taskId; status = "cancelling" }
      continue
    }
    $reader = New-Object IO.StreamReader($context.Request.InputStream, [Text.Encoding]::UTF8)
    $body = $reader.ReadToEnd()
    $reader.Close()
    if ($body.Length -gt 70000) { Send-JsonResponse $context 413 @{ error = "Request is too large" }; continue }
    $request = $body | ConvertFrom-Json
    $script = [string]$request.script
    if ([string]::IsNullOrWhiteSpace($script)) { Send-JsonResponse $context 400 @{ error = "A script is required" }; continue }
    if ($script.Length -gt 65536) { Send-JsonResponse $context 413 @{ error = "Script is too large" }; continue }
    try { $taskId = ([Guid]([string]$request.executionId)).ToString() } catch { Send-JsonResponse $context 400 @{ error = "A valid executionId is required" }; continue }
    $statePath = Get-TaskStatePath $taskId
    if (Test-Path $statePath) {
      $existing = Get-Content -Path $statePath -Raw | ConvertFrom-Json
      if (@("scheduled", "running", "cancelling") -contains [string]$existing.status) {
        Send-JsonResponse $context 409 @{ error = "Execution task is already scheduled"; taskId = $taskId }
        continue
      }
    }
    $payloadPath = Join-Path $TaskDirectory "$taskId.payload.json"
    $body | Set-Content -Path $payloadPath -Encoding UTF8
    Write-TaskState $taskId $taskId "scheduled" $null $null
    $worker = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "\`"$PSCommandPath\`"", "-WorkerPayloadPath", "\`"$payloadPath\`"") -WindowStyle Hidden -PassThru
    $workerProcessPath = Get-WorkerProcessPath $taskId
    [string]$worker.Id | Set-Content -Path $workerProcessPath -Encoding ASCII
    $latestState = Get-Content -Path $statePath -Raw | ConvertFrom-Json
    if (@("succeeded", "failed", "timed_out", "cancelled") -contains [string]$latestState.status) {
      Remove-Item -Path $workerProcessPath -Force -ErrorAction SilentlyContinue
    }
    Send-JsonResponse $context 202 @{ scheduled = $true; executionId = $taskId; taskId = $taskId }
  } catch {
    try { Send-JsonResponse $context 400 @{ error = $_.Exception.Message } } catch { }
  }
}
`;
}

// Derived from what gets installed, so that no change to the agent can ship
// without machines running an older one being recognised as outdated.
const versions = {
  windows: fingerprint(windowsProgram("", "") + WINDOWS_AGENT_TASK),
  unix: fingerprint(unixProgram("", "") + UNIX_AGENT_SERVICE)
};

function fingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 10);
}

export function commandAgentVersion(platform: "windows" | "unix"): string {
  return versions[platform];
}

export function unixAgentProgram(agentToken: string): string {
  return unixProgram(agentToken, versions.unix);
}

export function windowsAgentProgram(agentToken: string): string {
  return windowsProgram(agentToken, versions.windows);
}
