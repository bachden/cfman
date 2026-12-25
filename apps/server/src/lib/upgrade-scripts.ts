import { UNIX_AGENT_SERVICE, unixAgentProgram, WINDOWS_AGENT_TASK, windowsAgentProgram } from "./agent-programs.js";
import type { CloudflaredRelease } from "./cloudflared-release.js";

// The command agent and cloudflared are the only way into the machine, so an
// upgrade must never depend on the one it replaces:
//   1. the agent only runs a small launcher, which hands the real script to
//      the system's own scheduler, out of reach of the agent's shutdown;
//   2. everything is downloaded and checked before anything is stopped;
//   3. the previous version stays on disk and is put back unless the new one
//      proves that it works;
//   4. results go straight to cfman, not through the tunnel.
// The scripts stay ASCII: Windows PowerShell 5.1 reads a file without a byte
// order mark in the machine's legacy code page.

type Target = { platform: "windows" | "unix"; upgradeId: string; token: string; publicBaseUrl: string };

export function upgradeLauncher(input: Target): string {
  const scriptUrl = `${input.publicBaseUrl}/api/public/upgrades/${input.token}/script`;
  const reportUrl = `${input.publicBaseUrl}/api/public/upgrades/report`;
  if (input.platform === "windows") {
    return String.raw`$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
try {
  $directory = Join-Path $env:ProgramData "cfman"
  if (-not (Test-Path (Join-Path $directory "command-agent.ps1"))) { throw "This machine was enrolled by an early cfman version and needs a new enrollment" }
  $file = Join-Path $directory "upgrade-${input.upgradeId}.ps1"
  Invoke-WebRequest -Uri "${scriptUrl}" -OutFile $file -UseBasicParsing -TimeoutSec 40
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $file + '"')
  $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
  Register-ScheduledTask -TaskName "CFManUpgrade-${input.upgradeId}" -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName "CFManUpgrade-${input.upgradeId}"
} catch {
  $body = @{ token = "${input.token}"; status = "failed"; step = "launch"; message = "Nothing was changed: $($_.Exception.Message)" } | ConvertTo-Json -Compress
  Invoke-RestMethod -Method Post -Uri "${reportUrl}" -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 15 | Out-Null
}
`;
  }
  return String.raw`umask 077
LABEL="cfman-upgrade-${input.upgradeId}"
fail() {
  curl -sS -o /dev/null --max-time 15 -X POST '${reportUrl}' -H 'Content-Type: application/json' \
    --data "{\"token\":\"${input.token}\",\"status\":\"failed\",\"step\":\"launch\",\"message\":\"Nothing was changed: $1\"}"
  exit 1
}
if [ "$(uname -s)" = "Linux" ]; then STATE_DIR="/var/lib/cfman"; else STATE_DIR="/Library/Application Support/cfman"; fi
[ -f "$STATE_DIR/command-agent.py" ] || fail "This machine was enrolled by an early cfman version and needs a new enrollment"
SCRIPT="$STATE_DIR/$LABEL.sh"
curl -fsSL --max-time 40 '${scriptUrl}' -o "$SCRIPT" || fail "The upgrade script could not be downloaded"
BASH_BIN="$(command -v bash)" || fail "bash is required"
if [ "$(uname -s)" = "Linux" ]; then
  command -v systemd-run >/dev/null 2>&1 || fail "systemd-run is required"
  systemd-run --unit="$LABEL" "$BASH_BIN" "$SCRIPT" || fail "systemd did not start the upgrade"
else
  PLIST="$STATE_DIR/$LABEL.plist"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>$BASH_BIN</string><string>$SCRIPT</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
EOF
  launchctl bootstrap system "$PLIST" || fail "launchd did not start the upgrade"
fi
`;
}

export function upgradeScript(input: Target & {
  component: "command_agent" | "cloudflared";
  agentToken: string;
  targetVersion: string;
  release: CloudflaredRelease | null;
}): string {
  const base = `${input.publicBaseUrl}/api/public/upgrades`;
  const context = { ...input, reportUrl: `${base}/report`, probeUrl: `${base}/probe` };
  if (input.component === "command_agent") return input.platform === "windows" ? windowsAgentUpgrade(context) : unixAgentUpgrade(context);
  if (!input.release) throw new Error("A cloudflared upgrade needs a release");
  return input.platform === "windows"
    ? windowsCloudflaredUpgrade({ ...context, release: input.release })
    : unixCloudflaredUpgrade({ ...context, release: input.release });
}

type Context = { upgradeId: string; token: string; agentToken: string; targetVersion: string; reportUrl: string; probeUrl: string };

// ---------------------------------------------------------------- Windows

function windowsPrelude(input: Context): string {
  return String.raw`$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
$UpgradeToken = "${input.token}"
$TargetVersion = "${input.targetVersion}"
$StateDirectory = Join-Path $env:ProgramData "cfman"
$Changed = $false

function Invoke-Cfman([string]$Url, $Payload) {
  $body = [Text.Encoding]::UTF8.GetBytes(($Payload | ConvertTo-Json -Compress))
  return Invoke-RestMethod -Method Post -Uri $Url -ContentType "application/json; charset=utf-8" -Body $body -TimeoutSec 20
}

# Never throws: a lost report must not be taken for a failed upgrade.
function Send-Report([string]$Status, [string]$Step, [string]$Message) {
  $payload = @{ token = $UpgradeToken; status = $Status; step = $Step; message = $Message.Substring(0, [Math]::Min($Message.Length, 1800)) }
  $attempts = if ($Status -eq "running") { 2 } else { 30 }
  for ($attempt = 1; $attempt -le $attempts; $attempt++) {
    try { Invoke-Cfman "${input.reportUrl}" $payload | Out-Null; return } catch { }
    if ($attempt -lt $attempts) { Start-Sleep -Seconds $(if ($Status -eq "running") { 1 } else { 10 }) }
  }
}

function Remove-Upgrade {
  Remove-Item -Path $PSCommandPath -Force -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName "CFManUpgrade-${input.upgradeId}" -Confirm:$false -ErrorAction SilentlyContinue
}
`;
}

function windowsAgentUpgrade(input: Context): string {
  return `${windowsPrelude(input)}${String.raw`
$taskName = "CFManCommandAgent"
$agentScript = Join-Path $StateDirectory "command-agent.ps1"
$candidate = "$agentScript.new"
$previous = "$agentScript.previous"

# Leaves the workers alone, which run scripts in processes of their own.
function Stop-Agent {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*cfman*command-agent.ps1*" -and $_.CommandLine -notlike "*-WorkerPayloadPath*" } |
    ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Terminate -ErrorAction SilentlyContinue | Out-Null }
}

function Wait-Agent([string]$Version) {
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    try {
      $health = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:47831/health" -Headers @{ "X-Cloudflare-Man-Agent-Token" = "${input.agentToken}" } -TimeoutSec 2
      if ($health.ready -and (-not $Version -or $health.version -eq $Version)) { return $true }
    } catch { }
    Start-Sleep -Seconds 1
  }
  return $false
}

try {
  Send-Report "running" "prepare" "Preparing command agent $TargetVersion"
  if (-not (Test-Path $agentScript)) { throw "No command agent was found at $agentScript" }
  $previousTask = Export-ScheduledTask -TaskName $taskName
  $agentProgram = @'
`}${windowsAgentProgram(input.agentToken)}${String.raw`
'@
  Set-Content -Path $candidate -Value $agentProgram -Encoding UTF8
  $tokens = $null
  $parseErrors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($candidate, [ref]$tokens, [ref]$parseErrors)
  if ($parseErrors.Count) { throw "The new agent does not parse on this machine: $($parseErrors[0].Message)" }
  Copy-Item -Path $agentScript -Destination $previous -Force
  # The request that launched this upgrade has to be answered first.
  Start-Sleep -Seconds 3

  Send-Report "running" "install" "Replacing the command agent"
  $Changed = $true
  Stop-Agent
  Move-Item -Path $candidate -Destination $agentScript -Force
${WINDOWS_AGENT_TASK}  Start-ScheduledTask -TaskName $taskName
  if (-not (Wait-Agent $TargetVersion)) { throw "The new command agent did not become ready" }
  Send-Report "succeeded" "complete" "Command agent $TargetVersion is running"
} catch {
  $reason = $_.Exception.Message
  if (-not $Changed) {
    Send-Report "failed" "prepare" "Nothing was changed: $reason"
  } else {
    Send-Report "running" "rollback" "Restoring the previous command agent: $reason"
    try {
      Stop-Agent
      Copy-Item -Path $previous -Destination $agentScript -Force
      Register-ScheduledTask -TaskName $taskName -Xml $previousTask -Force | Out-Null
      # An older task definition may refuse to start on battery power.
      $task = Get-ScheduledTask -TaskName $taskName
      $task.Settings.StopIfGoingOnBatteries = $false
      $task.Settings.DisallowStartIfOnBatteries = $false
      Set-ScheduledTask -InputObject $task | Out-Null
      Start-ScheduledTask -TaskName $taskName
      if (-not (Wait-Agent "")) { throw "the previous command agent did not become ready either" }
      Send-Report "rolled_back" "rollback" "The previous command agent is running again. Reason: $reason"
    } catch {
      Send-Report "failed" "rollback" "$reason. Rolling back failed too: $($_.Exception.Message)"
    }
  }
} finally {
  Remove-Item -Path $candidate, $previous -Force -ErrorAction SilentlyContinue
  Remove-Upgrade
}
`}`;
}

function windowsCloudflaredUpgrade(input: Context & { release: CloudflaredRelease }): string {
  const assets = ["amd64", "386"].flatMap((architecture) => {
    const asset = input.release.assets[`cloudflared-windows-${architecture}.exe`];
    return asset ? [`  "${architecture}" = @{ Url = "${asset.url}"; ApiUrl = "${asset.apiUrl}"; Sha256 = "${asset.sha256}" }`] : [];
  });
  return `${windowsPrelude(input)}
$Assets = @{
${assets.join("\n")}
}
${String.raw`
# Two answers in a row, so a connection that is just closing does not count.
function Wait-Tunnel([int]$Seconds) {
  $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
  $answers = 0
  while ([DateTime]::UtcNow -lt $deadline) {
    $reachable = $false
    try { $reachable = [bool](Invoke-Cfman "${input.probeUrl}" @{ token = $UpgradeToken }).reachable } catch { }
    if ($reachable) { $answers++ } else { $answers = 0 }
    if ($answers -ge 2) { return $true }
    Start-Sleep -Seconds 3
  }
  return $false
}

function Switch-Binary([string]$Source) {
  Stop-Service -Name "cloudflared" -Force
  (Get-Service -Name "cloudflared").WaitForStatus("Stopped", [TimeSpan]::FromSeconds(30))
  # The file stays locked for a moment after the service has stopped.
  for ($attempt = 1; ; $attempt++) {
    try { Copy-Item -Path $Source -Destination $binary -Force; break } catch { if ($attempt -ge 10) { throw } }
    Start-Sleep -Seconds 1
  }
  Start-Service -Name "cloudflared"
}

$candidate = $null
$previous = $null
$KeepPrevious = $false
try {
  Send-Report "running" "prepare" "Downloading cloudflared $TargetVersion"
  $service = Get-CimInstance Win32_Service -Filter "Name = 'cloudflared'"
  if (-not $service) { throw "The cloudflared service is not installed" }
  if ($service.PathName -notmatch '^\s*(?:"([^"]+\.exe)"|(.+?\.exe))') { throw "The cloudflared service has no recognisable program path" }
  $binary = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
  $candidate = Join-Path (Split-Path -Parent $binary) "cloudflared.new.exe"
  $previous = Join-Path (Split-Path -Parent $binary) "cloudflared.previous.exe"
  $asset = $Assets[$(if ([Environment]::Is64BitOperatingSystem) { "amd64" } else { "386" })]
  if (-not $asset) { throw "This cloudflared release has no file for this machine" }
  # GitHub's download host can be down while its API still serves the file.
  try {
    Invoke-WebRequest -Uri $asset.Url -OutFile $candidate -UseBasicParsing -TimeoutSec 300
  } catch {
    Invoke-WebRequest -Uri $asset.ApiUrl -OutFile $candidate -UseBasicParsing -TimeoutSec 300 -Headers @{ "Accept" = "application/octet-stream"; "User-Agent" = "cfman" }
  }
  if ((Get-FileHash -Path $candidate -Algorithm SHA256).Hash -ne $asset.Sha256) { throw "The downloaded cloudflared does not match its published checksum" }
  if ((Get-AuthenticodeSignature $candidate).Status -ne "Valid") { throw "The downloaded cloudflared has an invalid Authenticode signature" }
  # Anything a native program writes to stderr is an error under "Stop".
  $ErrorActionPreference = "Continue"
  $reported = (& $candidate --version 2>&1 | Out-String)
  $ErrorActionPreference = "Stop"
  if (-not $reported.Contains($TargetVersion)) { throw "The downloaded cloudflared does not run on this machine" }
  if (-not (Wait-Tunnel 40)) { throw "cfman cannot reach this machine through the tunnel now, so it could not tell whether the new version works" }
  Copy-Item -Path $binary -Destination $previous -Force

  Send-Report "running" "install" "Restarting cloudflared with version $TargetVersion"
  $Changed = $true
  Switch-Binary $candidate
  Start-Sleep -Seconds 3
  if (-not (Wait-Tunnel 120)) { throw "The tunnel did not come back with cloudflared $TargetVersion" }
  Send-Report "succeeded" "complete" "cloudflared $TargetVersion is running and the tunnel is reachable"
} catch {
  $ErrorActionPreference = "Stop"
  $reason = $_.Exception.Message
  if (-not $Changed) {
    Send-Report "failed" "prepare" "Nothing was changed: $reason"
  } else {
    try {
      Switch-Binary $previous
      if (-not (Wait-Tunnel 120)) { throw "the tunnel did not come back with the previous version either" }
      Send-Report "rolled_back" "rollback" "The previous cloudflared is running again. Reason: $reason"
    } catch {
      $KeepPrevious = $true
      Send-Report "failed" "rollback" "$reason. Rolling back failed too: $($_.Exception.Message). The previous version is kept at $previous"
    }
  }
} finally {
  if ($candidate) { Remove-Item -Path $candidate -Force -ErrorAction SilentlyContinue }
  if ($previous -and -not $KeepPrevious) { Remove-Item -Path $previous -Force -ErrorAction SilentlyContinue }
  Remove-Upgrade
}
`}`;
}

// ------------------------------------------------------------------- Unix

function unixPrelude(input: Context): string {
  return String.raw`#!/usr/bin/env bash
set -u
umask 077
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
UPGRADE_TOKEN='${input.token}'
TARGET_VERSION='${input.targetVersion}'
LABEL='cfman-upgrade-${input.upgradeId}'
if [ "$(uname -s)" = "Linux" ]; then
  OS_NAME="linux"
  STATE_DIR="/var/lib/cfman"
else
  OS_NAME="darwin"
  STATE_DIR="/Library/Application Support/cfman"
fi
WORK_DIR=""

# Never fails: a lost report must not be taken for a failed upgrade.
report() {
  report_message="$(printf '%s' "$3" | head -c 1800 | base64 | tr -d '\r\n')"
  if [ "$1" = "running" ]; then report_attempts=2; report_pause=1; else report_attempts=30; report_pause=10; fi
  while [ "$report_attempts" -gt 0 ]; do
    if curl -fsS -o /dev/null --max-time 20 -X POST '${input.reportUrl}' -H 'Content-Type: application/json' \
      --data "{\"token\":\"$UPGRADE_TOKEN\",\"status\":\"$1\",\"step\":\"$2\",\"messageBase64\":\"$report_message\"}"; then return 0; fi
    report_attempts=$((report_attempts - 1))
    [ "$report_attempts" -gt 0 ] && sleep "$report_pause"
  done
  return 0
}

# Ends with removing its own launchd job, which stops this script.
finish() {
  [ -n "$WORK_DIR" ] && rm -rf "$WORK_DIR"
  rm -f "$STATE_DIR/$LABEL.sh" "$STATE_DIR/$LABEL.plist"
  [ "$OS_NAME" = "darwin" ] && launchctl bootout "system/$LABEL" >/dev/null 2>&1
  exit 0
}

unchanged() {
  report "failed" "prepare" "Nothing was changed: $1"
  finish
}
`;
}

function unixAgentUpgrade(input: Context): string {
  return `${unixPrelude(input)}
${UNIX_AGENT_SERVICE}${String.raw`
AGENT_SCRIPT="$STATE_DIR/command-agent.py"
if [ "$OS_NAME" = "linux" ]; then
  SERVICE_FILE="/etc/systemd/system/cfman-command-agent.service"
else
  SERVICE_FILE="/Library/LaunchDaemons/cfman.command-agent.plist"
fi

restart_agent() {
  if [ "$OS_NAME" = "linux" ]; then
    systemctl daemon-reload && systemctl restart cfman-command-agent.service
    return
  fi
  launchctl bootout system/cfman.command-agent >/dev/null 2>&1
  # launchd refuses the label for a moment while the old job shuts down.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    launchctl bootstrap system "$SERVICE_FILE" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

# An empty version accepts any agent that answers.
wait_agent() {
  for _ in $(seq 1 30); do
    if health="$(curl -fsS --max-time 2 -H 'X-Cloudflare-Man-Agent-Token: ${input.agentToken}' http://127.0.0.1:47831/health 2>/dev/null)"; then
      case "$health" in *"$1"*) return 0 ;; esac
    fi
    sleep 1
  done
  return 1
}

report "running" "prepare" "Preparing command agent $TARGET_VERSION"
[ -f "$AGENT_SCRIPT" ] && [ -f "$SERVICE_FILE" ] || unchanged "No command agent is installed in $STATE_DIR"
# Keeps the interpreter the agent already runs on.
if [ "$OS_NAME" = "linux" ]; then
  PYTHON_BIN="$(sed -n 's/^ExecStart=\([^ ]*\) .*/\1/p' "$SERVICE_FILE" | head -n 1)"
else
  PYTHON_BIN="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$SERVICE_FILE" 2>/dev/null)"
fi
[ -x "$PYTHON_BIN" ] || PYTHON_BIN="$(command -v python3)" || unchanged "python3 was not found"
WORK_DIR="$(mktemp -d "$STATE_DIR/upgrade.XXXXXX")" || unchanged "No working folder could be created"
cat > "$WORK_DIR/new.py" <<'PYTHON'
`}${unixAgentProgram(input.agentToken)}${String.raw`
PYTHON
"$PYTHON_BIN" -c 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())' "$WORK_DIR/new.py" || unchanged "The new agent does not parse with $PYTHON_BIN"
chmod 700 "$WORK_DIR/new.py"
cp -p "$AGENT_SCRIPT" "$WORK_DIR/previous.py" && cp -p "$SERVICE_FILE" "$WORK_DIR/previous.service" || unchanged "The current agent could not be backed up"
# The request that launched this upgrade has to be answered first.
sleep 3

report "running" "install" "Replacing the command agent"
if mv -f "$WORK_DIR/new.py" "$AGENT_SCRIPT" && write_agent_service && chmod 644 "$SERVICE_FILE" && restart_agent && wait_agent "$TARGET_VERSION"; then
  report "succeeded" "complete" "Command agent $TARGET_VERSION is running"
  finish
fi
report "running" "rollback" "The new command agent did not become ready; restoring the previous one"
if cp -p "$WORK_DIR/previous.py" "$AGENT_SCRIPT" && cp -p "$WORK_DIR/previous.service" "$SERVICE_FILE" && restart_agent && wait_agent ""; then
  report "rolled_back" "rollback" "The previous command agent is running again. Reason: the new one did not become ready"
else
  report "failed" "rollback" "The new command agent did not become ready, and neither did the previous one after it was restored"
fi
finish
`}`;
}

function unixCloudflaredUpgrade(input: Context & { release: CloudflaredRelease }): string {
  const cases = [["linux-amd64", ""], ["linux-arm64", ""], ["darwin-amd64", ".tgz"], ["darwin-arm64", ".tgz"]].flatMap(([system, extension]) => {
    const asset = input.release.assets[`cloudflared-${system}${extension}`];
    return asset ? [`  ${system}) ASSET_URL='${asset.url}'; ASSET_API_URL='${asset.apiUrl}'; ASSET_SHA256='${asset.sha256}' ;;`] : [];
  });
  return `${unixPrelude(input)}
case "$(uname -m)" in
  x86_64|amd64) CF_ARCH="amd64" ;;
  arm64|aarch64) CF_ARCH="arm64" ;;
  *) CF_ARCH="unknown" ;;
esac
ASSET_URL=""
case "$OS_NAME-$CF_ARCH" in
${cases.join("\n")}
esac
${String.raw`
# Two answers in a row, so a connection that is just closing does not count.
wait_tunnel() {
  deadline=$(( $(date +%s) + $1 ))
  answers=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if curl -fsS --max-time 20 -X POST '${input.probeUrl}' -H 'Content-Type: application/json' --data "{\"token\":\"$UPGRADE_TOKEN\"}" 2>/dev/null | grep -q '"reachable":true'; then
      answers=$((answers + 1))
    else
      answers=0
    fi
    [ "$answers" -ge 2 ] && return 0
    sleep 3
  done
  return 1
}

restart_cloudflared() {
  if [ "$OS_NAME" = "linux" ]; then systemctl restart cloudflared.service; else launchctl kickstart -k system/com.cloudflare.cloudflared >/dev/null; fi
}

# Renames over the running program, which keeps its own copy open.
switch_binary() {
  cp "$1" "$BINARY.cfman-new" && chmod 755 "$BINARY.cfman-new" && mv -f "$BINARY.cfman-new" "$BINARY" || return 1
  command -v restorecon >/dev/null 2>&1 && restorecon "$BINARY" >/dev/null 2>&1
  restart_cloudflared
}

checksum() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

report "running" "prepare" "Downloading cloudflared $TARGET_VERSION"
[ -n "$ASSET_URL" ] || unchanged "This cloudflared release has no file for $OS_NAME/$(uname -m)"
if [ "$OS_NAME" = "linux" ]; then
  BINARY="$(sed -n 's/^ExecStart=\([^ ]*\) .*/\1/p' /etc/systemd/system/cloudflared.service 2>/dev/null | head -n 1)"
else
  BINARY="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' /Library/LaunchDaemons/com.cloudflare.cloudflared.plist 2>/dev/null)"
fi
[ -n "$BINARY" ] && [ -f "$BINARY" ] || unchanged "The cloudflared service was not found"
if [ -L "$BINARY" ] || dpkg -S "$BINARY" >/dev/null 2>&1 || rpm -qf "$BINARY" >/dev/null 2>&1; then
  unchanged "$BINARY belongs to a package manager. Update cloudflared with it instead"
fi
WORK_DIR="$(mktemp -d "$STATE_DIR/upgrade.XXXXXX")" || unchanged "No working folder could be created"
# GitHub's download host can be down while its API still serves the file.
curl -fsSL --max-time 300 "$ASSET_URL" -o "$WORK_DIR/asset" \
  || curl -fsSL --max-time 300 -H 'Accept: application/octet-stream' "$ASSET_API_URL" -o "$WORK_DIR/asset" \
  || unchanged "cloudflared could not be downloaded"
[ "$(checksum "$WORK_DIR/asset")" = "$ASSET_SHA256" ] || unchanged "The downloaded cloudflared does not match its published checksum"
if [ "$OS_NAME" = "darwin" ]; then
  tar -xzf "$WORK_DIR/asset" -C "$WORK_DIR" cloudflared || unchanged "The downloaded archive could not be unpacked"
else
  mv "$WORK_DIR/asset" "$WORK_DIR/cloudflared"
fi
# Tried from the folder it will live in: the state folder may forbid running programs.
cp "$WORK_DIR/cloudflared" "$BINARY.cfman-new" && chmod 755 "$BINARY.cfman-new" || unchanged "$BINARY cannot be written next to"
candidate_version="$("$BINARY.cfman-new" --version 2>&1)"
rm -f "$BINARY.cfman-new"
case "$candidate_version" in *"$TARGET_VERSION"*) ;; *) unchanged "The downloaded cloudflared does not run on this machine" ;; esac
wait_tunnel 40 || unchanged "cfman cannot reach this machine through the tunnel now, so it could not tell whether the new version works"
cp -p "$BINARY" "$WORK_DIR/previous" || unchanged "The current cloudflared could not be backed up"

report "running" "install" "Restarting cloudflared with version $TARGET_VERSION"
if switch_binary "$WORK_DIR/cloudflared" && sleep 3 && wait_tunnel 120; then
  report "succeeded" "complete" "cloudflared $TARGET_VERSION is running and the tunnel is reachable"
  finish
fi
if switch_binary "$WORK_DIR/previous" && wait_tunnel 120; then
  report "rolled_back" "rollback" "The previous cloudflared is running again. Reason: the tunnel did not come back with $TARGET_VERSION"
else
  report "failed" "rollback" "The tunnel did not come back with cloudflared $TARGET_VERSION, nor with the previous version after it was restored"
fi
finish
`}`;
}
