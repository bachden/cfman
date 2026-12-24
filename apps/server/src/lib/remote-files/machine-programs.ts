// The programs an enrolled machine runs to list a folder, send a file, or
// receive one. They are dispatched through the command agent that is already
// installed, so a machine enrolled before this feature existed supports it
// without being enrolled again.
//
// Each program carries its parameters as base64-encoded JSON, so nothing an
// operator types - a path, a file name - is ever interpreted as code.

export type MachineJob = {
  kind: "list" | "send" | "receive";
  // URL this one operation is reported and streamed to. It contains the
  // operation's own single-use token and is the machine's only credential.
  base: string;
  // For a listing, "" is the top (/ or the drives) and "~" the home folder of
  // the user the agent runs as. On Windows that is SYSTEM's, which nobody
  // wants to browse, so there "~" is the drives too.
  path?: string;
  folder?: string;
  name?: string;
  size?: number;
  // Send no more than this many bytes from the start of the file.
  limit?: number | undefined;
  overwrite?: boolean;
  maxEntries?: number;
};

const MIN_CHUNK = 1024 * 1024;
// Below the 100 MB Cloudflare accepts in one proxied request body.
const MAX_CHUNK = 64 * 1024 * 1024;
const FIRST_CHUNK = 4 * 1024 * 1024;
// How long a side keeps retrying without a single new byte getting through.
const STALL_SECONDS = 150;

const PYTHON_COMMON = `import base64, json, os, pwd, stat, sys, time, urllib.error, urllib.request
JOB = json.loads(base64.b64decode("__JOB__").decode("utf-8"))

def call(method, suffix, data=None, headers=None, timeout=60):
    merged = {"User-Agent": "cfman-command-agent/1.0", "Accept": "application/json"}
    merged.update(headers or {})
    request = urllib.request.Request(JOB["base"] + suffix, data=data, headers=merged, method=method)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8") or "{}")

def report(payload):
    body = json.dumps(payload).encode("ascii")
    for attempt in range(3):
        try:
            call("POST", "/report", body, {"Content-Type": "application/json"}, 30)
            return True
        except urllib.error.HTTPError as error:
            if error.code < 500:
                return False
        except Exception:
            pass
        time.sleep(1)
    return False

def describe(error):
    if isinstance(error, OSError) and error.strerror:
        return error.strerror + (": " + str(error.filename) if error.filename else "")
    return str(error) or error.__class__.__name__
`;

const PYTHON_LIST = `
def home():
    # From the user database: a service is often started without HOME.
    try:
        path = pwd.getpwuid(os.getuid()).pw_dir
    except KeyError:
        path = os.environ.get("HOME", "/")
    return path if os.path.isabs(path) and os.path.isdir(path) else "/"

def listing():
    path = home() if JOB["path"] == "~" else JOB["path"] or "/"
    if not os.path.isabs(path):
        raise ValueError("The path must be absolute")
    path = os.path.normpath(path)
    if path.startswith("//"):
        path = path[1:]
    entries = []
    with os.scandir(path) as found:
        for entry in found:
            try:
                info = entry.stat()
            except OSError:
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
            kind = "folder" if stat.S_ISDIR(info.st_mode) else "file" if stat.S_ISREG(info.st_mode) else "other"
            hidden = entry.name.startswith(".") or bool(getattr(info, "st_flags", 0) & stat.UF_HIDDEN)
            entries.append({"name": entry.name, "kind": kind, "hidden": hidden, "size": info.st_size if kind == "file" else None, "modifiedMs": int(info.st_mtime * 1000), "mode": stat.filemode(info.st_mode)})
    entries.sort(key=lambda item: item["name"])
    limit = JOB["maxEntries"]
    return {"ok": True, "path": path, "parent": None if path == "/" else os.path.dirname(path), "separator": "/", "truncated": len(entries) > limit, "entries": entries[:limit]}

try:
    report(listing())
except Exception as error:
    report({"ok": False, "error": describe(error)})
`;

const PYTHON_SEND = `
class FileChanged(Exception):
    pass

def slices(handle, offset, length):
    handle.seek(offset)
    while length:
        data = handle.read(min(262144, length))
        if not data:
            raise FileChanged("The file got shorter while it was being sent")
        length -= len(data)
        yield data

def send():
    path = JOB["path"]
    if not os.path.isabs(path):
        raise ValueError("The path must be absolute")
    # Checked before opening: opening a named pipe would block forever.
    if not stat.S_ISREG(os.stat(path).st_mode):
        raise ValueError("Not a regular file: " + path)
    with open(path, "rb") as handle:
        total = os.fstat(handle.fileno()).st_size
        size = min(total, JOB.get("limit") or total)
        if not report({"ok": True, "size": size, "fileSize": total, "name": os.path.basename(path)}):
            return
        offset = 0
        chunk = ${FIRST_CHUNK}
        cap = ${MAX_CHUNK}
        moved = time.monotonic()
        started = False
        while not started or offset < size:
            length = min(chunk, size - offset)
            began = time.monotonic()
            state = None
            try:
                if not started:
                    state = call("GET", "/state?wait=1")
                    started = state["clientReady"]
                    if not started:
                        moved = time.monotonic()
                        continue
                    if size == 0:
                        return
                    moved = time.monotonic()
                    continue
                state = call("PUT", "/content?offset=" + str(offset), slices(handle, offset, length),
                             {"Content-Type": "application/octet-stream", "Content-Length": str(length)}, 180)
                spent = time.monotonic() - began
                chunk = min(cap, chunk * 2) if spent < 5 else max(${MIN_CHUNK}, chunk // 2) if spent > 20 else chunk
            except urllib.error.HTTPError as error:
                if error.code in (404, 410):
                    return
                if error.code == 413:
                    cap = max(${MIN_CHUNK}, length // 2)
            except FileChanged:
                raise
            except Exception:
                pass
            if state is None:
                # The request died part way. cfman knows exactly how many
                # bytes it passed on, so carry on from there.
                chunk = min(cap, max(${MIN_CHUNK}, chunk // 2))
                time.sleep(1)
                try:
                    state = call("GET", "/state")
                except urllib.error.HTTPError as error:
                    if error.code in (404, 410):
                        return
                except Exception:
                    pass
            if state is not None and state["received"] > offset:
                offset = state["received"]
                moved = time.monotonic()
            elif time.monotonic() - moved > ${STALL_SECONDS}:
                raise IOError("The connection to cfman stalled")

try:
    send()
except Exception as error:
    report({"ok": False, "error": describe(error)})
`;

const PYTHON_RECEIVE = `
import shutil, uuid

def receive():
    folder, name, size = JOB["folder"], JOB["name"], JOB["size"]
    if not os.path.isabs(folder):
        raise ValueError("The folder must be absolute")
    if not os.path.isdir(folder):
        raise ValueError("Not a folder: " + folder)
    target = os.path.join(folder, name)

    def check_target():
        if os.path.isdir(target):
            raise ValueError("A folder with that name already exists: " + target)
        if os.path.lexists(target) and not JOB["overwrite"]:
            raise ValueError("Already exists: " + target)

    check_target()
    if shutil.disk_usage(folder).free < size:
        raise ValueError("Not enough free disk space in " + folder)
    # Written beside the target under a temporary name, so a transfer that
    # breaks off never leaves a truncated file where the real one belongs.
    temporary = os.path.join(folder, ".cfman-" + uuid.uuid4().hex + ".part")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            request = urllib.request.Request(JOB["base"] + "/content", headers={"User-Agent": "cfman-command-agent/1.0"})
            received = 0
            with urllib.request.urlopen(request, timeout=180) as response:
                while True:
                    data = response.read(262144)
                    if not data:
                        break
                    handle.write(data)
                    received += len(data)
            if received != size:
                raise IOError("The transfer broke off after {} of {} bytes".format(received, size))
            handle.flush()
            os.fsync(handle.fileno())
        check_target()
        if os.path.exists(target):
            existing = os.stat(target)
            os.chown(temporary, existing.st_uid, existing.st_gid)
            os.chmod(temporary, stat.S_IMODE(existing.st_mode))
        else:
            mask = os.umask(0)
            os.umask(mask)
            os.chmod(temporary, 0o666 & ~mask)
        os.replace(temporary, target)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
    report({"ok": True, "path": target})

try:
    receive()
except Exception as error:
    report({"ok": False, "error": describe(error)})
`;

// Written for Windows PowerShell 5.1. HttpWebRequest rather than
// Invoke-WebRequest, which holds a whole response in memory in that version.
const POWERSHELL_COMMON = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$job = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__JOB__')) | ConvertFrom-Json
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
[Net.ServicePointManager]::Expect100Continue = $false
function New-Call([string]$Method, [string]$Suffix, [int]$Seconds) {
  $call = [Net.WebRequest]::Create($job.base + $Suffix)
  $call.Method = $Method
  $call.UserAgent = 'cfman-command-agent/1.0'
  $call.Timeout = $Seconds * 1000
  $call.ReadWriteTimeout = $Seconds * 1000
  return $call
}
function Read-Reply($Call) {
  $response = $Call.GetResponse()
  try {
    $reader = New-Object IO.StreamReader($response.GetResponseStream(), [Text.Encoding]::UTF8)
    return ($reader.ReadToEnd() | ConvertFrom-Json)
  } finally { $response.Close() }
}
function Get-FailureCode($Failure) {
  $e = $Failure.Exception
  while ($e) {
    if ($e -is [Net.WebException] -and $e.Response) {
      $code = [int]$e.Response.StatusCode
      $e.Response.Close()
      return $code
    }
    $e = $e.InnerException
  }
  return 0
}
function Get-FailureText($Failure) {
  $e = $Failure.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  return $e.Message
}
function Send-Report($Body) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Compress -Depth 4))
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      $call = New-Call 'POST' '/report' 30
      $call.ContentType = 'application/json'
      $call.ContentLength = $bytes.Length
      $stream = $call.GetRequestStream()
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Close()
      [void](Read-Reply $call)
      return $true
    } catch {
      $code = Get-FailureCode $_
      if ($code -ge 400 -and $code -lt 500) { return $false }
      Start-Sleep -Seconds 1
    }
  }
  return $false
}
`;

const POWERSHELL_LIST = `
try {
  $entries = New-Object Collections.ArrayList
  $truncated = $false
  $path = [string]$job.path
  if ($path -eq '~') { $path = '' }
  $parent = $null
  if (-not $path) {
    foreach ($drive in [IO.DriveInfo]::GetDrives()) {
      if ($drive.IsReady) { [void]$entries.Add(@{ name = $drive.Name; kind = 'folder'; hidden = $false; size = $null; modifiedMs = $null }) }
    }
  } else {
    if ($path -match '^[A-Za-z]:$') { $path = $path + '\\' }
    if (-not [IO.Path]::IsPathRooted($path)) { throw 'The path must be absolute' }
    $folder = New-Object IO.DirectoryInfo($path)
    if (-not $folder.Exists) { throw "Not a folder: $path" }
    $path = $folder.FullName
    $parent = if ($folder.Parent) { $folder.Parent.FullName } else { '' }
    $epoch = New-Object DateTime(1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc))
    foreach ($entry in $folder.GetFileSystemInfos()) {
      if ($entries.Count -ge $job.maxEntries) { $truncated = $true; break }
      $isFolder = $entry -is [IO.DirectoryInfo]
      $size = $null
      if (-not $isFolder) { try { $size = $entry.Length } catch { } }
      [void]$entries.Add(@{ name = $entry.Name; kind = $(if ($isFolder) { 'folder' } else { 'file' }); hidden = [bool]($entry.Attributes -band [IO.FileAttributes]::Hidden); size = $size; modifiedMs = [long]($entry.LastWriteTimeUtc - $epoch).TotalMilliseconds })
    }
  }
  [void](Send-Report @{ ok = $true; path = $path; parent = $parent; separator = [string][IO.Path]::DirectorySeparatorChar; truncated = $truncated; entries = @($entries) })
} catch {
  [void](Send-Report @{ ok = $false; error = (Get-FailureText $_) })
}
`;

const POWERSHELL_SEND = `
$file = $null
try {
  $path = [string]$job.path
  if (-not [IO.Path]::IsPathRooted($path)) { throw 'The path must be absolute' }
  if (-not [IO.File]::Exists($path)) { throw "Not a file: $path" }
  $file = New-Object IO.FileStream($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  [long]$total = $file.Length
  [long]$size = $total
  if ($job.limit) { $size = [Math]::Min($total, [long]$job.limit) }
  if (-not (Send-Report @{ ok = $true; size = $size; fileSize = $total; name = [IO.Path]::GetFileName($path) })) { exit }
  $buffer = New-Object byte[] 262144
  [long]$offset = 0
  [long]$chunk = ${FIRST_CHUNK}
  [long]$cap = ${MAX_CHUNK}
  $moved = [DateTime]::UtcNow
  $started = $false
  while (-not $started -or $offset -lt $size) {
    $state = $null
    $changed = $false
    [long]$length = [Math]::Min($chunk, $size - $offset)
    $began = [DateTime]::UtcNow
    try {
      if (-not $started) {
        $state = Read-Reply (New-Call 'GET' '/state?wait=1' 60)
        $moved = [DateTime]::UtcNow
        $started = [bool]$state.clientReady
        if ($started -and $size -eq 0) { exit }
        continue
      }
      $call = New-Call 'PUT' "/content?offset=$offset" 180
      $call.ContentType = 'application/octet-stream'
      $call.AllowWriteStreamBuffering = $false
      $call.ContentLength = $length
      [void]$file.Seek($offset, [IO.SeekOrigin]::Begin)
      $stream = $call.GetRequestStream()
      [long]$left = $length
      while ($left -gt 0) {
        $count = $file.Read($buffer, 0, [int][Math]::Min([long]$buffer.Length, $left))
        if ($count -le 0) { $changed = $true; $call.Abort(); throw 'short' }
        $stream.Write($buffer, 0, $count)
        $left -= $count
      }
      $stream.Close()
      $state = Read-Reply $call
      $spent = ([DateTime]::UtcNow - $began).TotalSeconds
      if ($spent -lt 5) { $chunk = [Math]::Min($cap, $chunk * 2) } elseif ($spent -gt 20) { $chunk = [Math]::Max([long]${MIN_CHUNK}, [long][Math]::Floor($chunk / 2)) }
    } catch {
      $code = Get-FailureCode $_
      if ($code -eq 404 -or $code -eq 410) { exit }
      if ($code -eq 413) { $cap = [Math]::Max([long]${MIN_CHUNK}, [long][Math]::Floor($length / 2)) }
    }
    if ($changed) { throw 'The file got shorter while it was being sent' }
    if ($null -eq $state) {
      $chunk = [Math]::Min($cap, [Math]::Max([long]${MIN_CHUNK}, [long][Math]::Floor($chunk / 2)))
      Start-Sleep -Seconds 1
      try { $state = Read-Reply (New-Call 'GET' '/state' 60) } catch {
        $code = Get-FailureCode $_
        if ($code -eq 404 -or $code -eq 410) { exit }
      }
    }
    if ($null -ne $state -and $state.received -gt $offset) {
      $offset = $state.received
      $moved = [DateTime]::UtcNow
    } elseif (([DateTime]::UtcNow - $moved).TotalSeconds -gt ${STALL_SECONDS}) { throw 'The connection to cfman stalled' }
  }
} catch {
  [void](Send-Report @{ ok = $false; error = (Get-FailureText $_) })
} finally { if ($file) { $file.Close() } }
`;

const POWERSHELL_RECEIVE = `
$temporary = $null
$file = $null
try {
  $folder = [string]$job.folder
  $name = [string]$job.name
  if (-not [IO.Path]::IsPathRooted($folder)) { throw 'The folder must be absolute' }
  if (-not [IO.Directory]::Exists($folder)) { throw "Not a folder: $folder" }
  if ($name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) { throw "This machine does not allow the file name: $name" }
  $target = [IO.Path]::Combine($folder, $name)
  function Assert-Target {
    if ([IO.Directory]::Exists($target)) { throw "A folder with that name already exists: $target" }
    if ([IO.File]::Exists($target) -and -not $job.overwrite) { throw "Already exists: $target" }
  }
  Assert-Target
  $partial = [IO.Path]::Combine($folder, '.cfman-' + [Guid]::NewGuid().ToString('N') + '.part')
  $file = New-Object IO.FileStream($partial, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  $temporary = $partial
  $response = (New-Call 'GET' '/content' 180).GetResponse()
  [long]$received = 0
  try {
    $stream = $response.GetResponseStream()
    $buffer = New-Object byte[] 262144
    while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
      $file.Write($buffer, 0, $count)
      $received += $count
    }
  } finally { $response.Close() }
  if ($received -ne $job.size) { throw "The transfer broke off after $received of $($job.size) bytes" }
  $file.Flush($true)
  $file.Close()
  $file = $null
  Assert-Target
  if ([IO.File]::Exists($target)) { [IO.File]::Replace($temporary, $target, [NullString]::Value) } else { [IO.File]::Move($temporary, $target) }
  $temporary = $null
  [void](Send-Report @{ ok = $true; path = $target })
} catch {
  $message = Get-FailureText $_
  if ($file) { $file.Close() }
  if ($temporary) { try { [IO.File]::Delete($temporary) } catch { } }
  [void](Send-Report @{ ok = $false; error = $message })
}
`;

export function machineProgram(platform: "windows" | "unix", job: MachineJob): string {
  // JSON.stringify escapes a lone surrogate, which is how a Unix file name
  // that is not valid UTF-8 travels, so the encoded form always round-trips.
  const encoded = Buffer.from(JSON.stringify(job), "utf8").toString("base64");
  const program = platform === "windows"
    ? POWERSHELL_COMMON + { list: POWERSHELL_LIST, send: POWERSHELL_SEND, receive: POWERSHELL_RECEIVE }[job.kind]
    : PYTHON_COMMON + { list: PYTHON_LIST, send: PYTHON_SEND, receive: PYTHON_RECEIVE }[job.kind];
  return program.replace("__JOB__", () => encoded);
}

/**
 * The script handed to the command agent. The agent kills whatever it started
 * after five minutes, which a large file outlasts, so the program is detached
 * and the script itself returns at once. The program reports to cfman on its
 * own, and gives up on its own when the operation is over.
 */
export function machineScript(platform: "windows" | "unix", job: MachineJob): string {
  const program = machineProgram(platform, job);
  if (platform === "unix") {
    // python3 is what the command agent itself runs on, so it is there.
    return `python3 -I - >/dev/null 2>&1 <<'CFMAN_PROGRAM' &\n${program}\nCFMAN_PROGRAM\n`;
  }
  // A listing is over in moments; starting a second PowerShell for it would
  // only make browsing slower.
  if (job.kind === "list") return program;
  // Passed through the environment because the agent already delivers this
  // script as an encoded command line, which has a 32K character limit.
  return `$env:CFMAN_PROGRAM = @'\n${program}\n'@\nStart-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command','Invoke-Expression $env:CFMAN_PROGRAM' -WindowStyle Hidden\n`;
}
