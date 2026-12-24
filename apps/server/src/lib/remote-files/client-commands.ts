// Ready-made commands for whoever holds an upload URL and has only a shell:
// the same protocol the webapp speaks. The file goes out as consecutive
// requests, smaller ones when a proxy answers 413 or the line is slow, and a
// request that breaks off is resumed from the byte count cfman reports.

export const FILE_PLACEHOLDER = "PATH_TO_FILE";

const MIN_CHUNK = 1024 * 1024;
const FIRST_CHUNK = 8 * 1024 * 1024;
// Below the 100 MB Cloudflare accepts in one proxied request body.
const MAX_CHUNK = 64 * 1024 * 1024;
// Attempts, about a second apart at the least, without one new byte arriving.
const MAX_ATTEMPTS = 40;

// dd reads whole megabytes, so a request that resumes in the middle of one
// first sends just the rest of it. Cutting everything with tail would work at
// any offset, but the one macOS ships is a hundred times slower.
const SH = `sh -s -- '${FILE_PLACEHOLDER}' <<'CFMAN_UPLOAD'
F=$1; U='__URL__'; S=__SIZE__; O=0; N=0; C=${FIRST_CHUNK}; M=${MAX_CHUNK}
[ -f "$F" ] || { echo "No such file: $F" >&2; exit 1; }
[ $(wc -c < "$F") -eq $S ] || { echo "The file is not the declared $S bytes" >&2; exit 1; }
state() { curl -sS -m 30 -w '\\n%{http_code}' "$U"; }
code() { printf '%s\\n' "$R" | tail -n 1; }
while :; do
  T=$(date +%s); L=$((S - O)); [ $L -le $C ] || L=$C
  A=$((O % 1048576)); if [ $A -gt 0 ] && [ $L -gt $((1048576 - A)) ]; then L=$((1048576 - A)); fi
  part() {
    if [ $A -gt 0 ]; then tail -c +$((O + 1)) "$F" 2>/dev/null | head -c $L
    else dd if="$F" bs=1048576 skip=$((O / 1048576)) count=$(((L + 1048575) / 1048576)) 2>/dev/null; fi
  }
  if [ $L -gt 0 ]; then
    R=$(part | curl -sS -m 600 -X PUT -H 'Content-Type: application/octet-stream' --data-binary @- -w '\\n%{http_code}' "$U/content?offset=$O")
  else sleep 1; R=$(state); fi
  K=$(code); E=$(($(date +%s) - T))
  if [ "$K" = 200 ]; then
    if [ $E -lt 5 ]; then C=$((C * 2)); elif [ $E -gt 20 ]; then C=$((C / 2)); fi
  else
    [ "$K" != 413 ] || M=$((L / 2))
    C=$((C / 2)); sleep 1; R=$(state); K=$(code)
    case $K in 404|410) printf '%s\\n' "$R" >&2; exit 1;; esac
  fi
  [ $M -ge ${MIN_CHUNK} ] || M=${MIN_CHUNK}; [ $C -ge ${MIN_CHUNK} ] || C=${MIN_CHUNK}; [ $C -le $M ] || C=$M
  C=$((C / 1048576 * 1048576))
  case $R in *'"done":true'*) printf '%s\\n' "$R" | head -n 1; exit 0;; esac
  P=$(printf '%s\\n' "$R" | sed -n 's/.*"received":\\([0-9][0-9]*\\).*/\\1/p' | head -n 1)
  if [ -n "$P" ] && [ "$P" -gt $O ]; then O=$P; N=0; else N=$((N + 1)); fi
  [ $N -lt ${MAX_ATTEMPTS} ] || { echo "Upload stalled at $O of $S bytes" >&2; exit 1; }
done
CFMAN_UPLOAD`;

// Runs in Windows PowerShell 5.1 as well. It throws instead of exiting, which
// would close the shell it was pasted into.
const POWERSHELL = `& {
param([string]$Path)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
$url = '__URL__'; [long]$size = __SIZE__; [long]$offset = 0; [long]$chunk = ${FIRST_CHUNK}; [long]$cap = ${MAX_CHUNK}; $misses = 0
function Send-Part([string]$Method, [string]$Uri, [long]$Length) {
  $call = [Net.WebRequest]::Create($Uri); $call.Method = $Method; $call.Timeout = 600000; $call.UserAgent = 'cfman-upload'
  try {
    if ($Method -eq 'PUT') {
      $call.ContentType = 'application/octet-stream'; $call.AllowWriteStreamBuffering = $false; $call.ContentLength = $Length
      [void]$file.Seek($offset, 'Begin'); $out = $call.GetRequestStream(); $left = $Length
      while ($left -gt 0) {
        $count = $file.Read($buffer, 0, [int][Math]::Min([long]$buffer.Length, $left))
        if ($count -le 0) { $call.Abort(); throw 'The file changed while it was being sent' }
        $out.Write($buffer, 0, $count); $left -= $count
      }
      $out.Close()
    }
    $answer = $call.GetResponse(); $code = 200
  } catch {
    $e = $_.Exception; while ($e -and -not ($e -is [Net.WebException] -and $e.Response)) { $e = $e.InnerException }
    if (-not $e) { return @{ code = 0; text = $_.Exception.Message } }
    $answer = $e.Response; $code = [int]$answer.StatusCode
  }
  $reader = New-Object IO.StreamReader($answer.GetResponseStream(), [Text.Encoding]::UTF8)
  try { return @{ code = $code; text = $reader.ReadToEnd() } } catch { return @{ code = 0; text = $_.Exception.Message } } finally { $answer.Close() }
}
$file = [IO.File]::OpenRead((Resolve-Path -LiteralPath $Path).ProviderPath)
try {
  if ($file.Length -ne $size) { throw "The file is not the declared $size bytes" }
  $buffer = New-Object byte[] 262144
  while ($true) {
    $began = [DateTime]::UtcNow; $length = [Math]::Min($chunk, $size - $offset)
    if ($length -gt 0) { $reply = Send-Part 'PUT' "$url/content?offset=$offset" $length } else { Start-Sleep 1; $reply = Send-Part 'GET' $url 0 }
    $spent = ([DateTime]::UtcNow - $began).TotalSeconds
    if ($reply.code -eq 200) {
      if ($spent -lt 5) { $chunk *= 2 } elseif ($spent -gt 20) { $chunk = [long][Math]::Floor($chunk / 2) }
    } else {
      if ($reply.code -eq 413) { $cap = [long][Math]::Floor($length / 2) }
      $chunk = [long][Math]::Floor($chunk / 2); Start-Sleep 1; $reply = Send-Part 'GET' $url 0
      if (404, 410 -contains $reply.code) { throw $reply.text }
    }
    $cap = [Math]::Max([long]${MIN_CHUNK}, $cap); $chunk = [Math]::Min($cap, [Math]::Max([long]${MIN_CHUNK}, $chunk))
    $state = $null
    if ($reply.code -eq 200) { try { $state = $reply.text | ConvertFrom-Json } catch { } }
    if ($state -and $state.done) { Write-Output $reply.text; break }
    if ($state -and $state.received -gt $offset) { $offset = $state.received; $misses = 0 } else { $misses++ }
    if ($misses -ge ${MAX_ATTEMPTS}) { throw "Upload stalled at $offset of $size bytes" }
  }
} finally { $file.Close() }
} '${FILE_PLACEHOLDER}'`;

export function uploadCommand(shell: "sh" | "powershell", transferUrl: string, size: number): string {
  // Both scripts put the URL between single quotes; a URL has no literal one.
  const url = transferUrl.replaceAll("'", "%27");
  return (shell === "sh" ? SH : POWERSHELL).replace("__URL__", () => url).replace("__SIZE__", () => String(size));
}
