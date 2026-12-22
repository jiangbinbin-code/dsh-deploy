/**
 * Remote-host command dialect.
 *
 * The engine and transport talk in operations (create a directory, back up a
 * file, list processes, probe a port) instead of hard-coded POSIX shell. Linux
 * keeps the original sh commands; Windows hosts are driven through encoded
 * Windows PowerShell 5.1 commands so the result does not depend on the default
 * SSH shell or on cmd/PowerShell quoting rules.
 *
 * @module dsh-deploy/remote
 */
import { posix, win32 } from 'node:path'
import { quote } from './core.js'

export const SUPPORTED_OS = ['linux', 'windows']

/** Missing means the historical Linux path; anything unknown fails closed. */
export function normalizeOs(value) {
  if (value === undefined || value === null || value === '' || value === 'linux') return 'linux'
  if (value === 'windows') return 'windows'
  throw new Error(`unsupported operating system "${value}" (supported: linux, windows)`)
}

/** Windows PowerShell 5.1 encodes -EncodedCommand input as UTF-16LE base64. */
export function encodePowerShell(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64')
}

export function powershellCommand(script) {
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShell(script)}`
}

/**
 * PowerShell expression yielding a literal string. Values travel as base64 so
 * quotes, `$`, backticks, newlines and non-ASCII text never need escaping in
 * the command line or in the script text.
 */
function psValue(value) {
  const encoded = Buffer.from(String(value), 'utf8').toString('base64')
  return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`
}

const WINDOWS_SCRIPT_EXTENSIONS = ['.ps1', '.bat', '.cmd']

function stripOuterQuotes(value) {
  const text = String(value ?? '').trim()
  return /^".*"$/.test(text) ? text.slice(1, -1) : text
}

/** True when the value names a Windows startup script this plugin can launch. */
export function isWindowsStartScript(value) {
  const raw = stripOuterQuotes(value)
  return raw.length > 0 && WINDOWS_SCRIPT_EXTENSIONS.includes(win32.extname(raw).toLowerCase())
}

/**
 * Windows OpenSSH's sftp-server exposes drive paths in its own POSIX-like
 * spelling (`/C:/dir/file`). Shell commands still use the native `C:\...` form.
 */
export function toSftpPath(os, remotePath) {
  if (normalizeOs(os) !== 'windows') return remotePath
  const normalized = String(remotePath).replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(normalized)) return `/${normalized}`
  return normalized
}

/**
 * SFTP path spellings to try for one upload. Modern Windows OpenSSH expects
 * `/C:/dir/file`; some older builds accepted `C:/dir/file` only. The second
 * candidate is only tried for the two SFTP errors those dialect differences
 * produce (NO_SUCH_FILE / BAD_MESSAGE).
 */
export function sftpPathCandidates(os, remotePath) {
  if (normalizeOs(os) !== 'windows') return [remotePath]
  const preferred = toSftpPath('windows', remotePath)
  const alternative = String(remotePath).replace(/\\/g, '/')
  return alternative !== preferred ? [preferred, alternative] : [preferred]
}

/** Upload one local file through an ssh2 SFTP session with dialect fallback. */
export async function putSftpFile(sftp, localPath, remotePath, { os = 'linux', onProgress = null } = {}) {
  const candidates = sftpPathCandidates(os, remotePath)
  let lastError = null
  for (const candidate of candidates) {
    try {
      await new Promise((done, fail) => {
        const callback = error => (error ? fail(error) : done())
        if (onProgress === null) {
          sftp.fastPut(localPath, candidate, callback)
          return
        }
        const options = {
          step: (transferred, chunk, total) => {
            try {
              onProgress({ sent: transferred, total })
            } catch {
              /* a broken progress callback must not abort the transfer */
            }
          },
        }
        try {
          sftp.fastPut(localPath, candidate, options, callback)
        } catch {
          sftp.fastPut(localPath, candidate, callback)
        }
      })
      return candidate
    } catch (error) {
      lastError = error
      const retryable = normalizeOs(os) === 'windows' && (error.code === 2 || error.code === 5)
      if (candidate === candidates[candidates.length - 1] || !retryable) throw error
    }
  }
  throw lastError
}

function windowsStartCommand(dir, startCmd) {
  const raw = stripOuterQuotes(startCmd)
  if (!isWindowsStartScript(raw)) {
    throw new Error(`Windows start script must be a .ps1, .bat or .cmd file (got "${startCmd}")`)
  }
  const scriptPath = win32.isAbsolute(raw) ? win32.normalize(raw) : win32.resolve(dir, raw)
  const extension = win32.extname(raw).toLowerCase()
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `Set-Location -LiteralPath ${psValue(dir)}`,
  ]
  if (extension === '.ps1') {
    lines.push(
      '$global:LASTEXITCODE = 0',
      `& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${psValue(scriptPath)}`,
    )
  } else {
    lines.push('$global:LASTEXITCODE = 0', `& ${psValue(scriptPath)}`)
  }
  lines.push('exit $LASTEXITCODE')
  return powershellCommand(lines.join('\n'))
}

function linuxOps() {
  return {
    os: 'linux',
    defaultStartCmd: './start.sh',
    join(dir, name) {
      return name ? posix.join(dir, name) : dir
    },
    basename(path) {
      return posix.basename(path)
    },
    precheckDir(dir) {
      return `mkdir -p ${quote(dir)} && test -d ${quote(dir)}`
    },
    backup(dir, fileName) {
      return `cd ${quote(dir)} && if [ -f ${quote(fileName)} ]; then cp -p ${quote(fileName)} ${quote(fileName)}.bak.$(date +%Y%m%d%H%M%S); echo backed-up; else echo no-existing; fi`
    },
    moveIntoPlace(from, to) {
      return `mv -f ${quote(from)} ${quote(to)}`
    },
    start(dir, startCmd) {
      return `cd ${quote(dir)} && ${startCmd}`
    },
    pids(keyword) {
      return `pgrep -f ${quote(keyword)} || true`
    },
    parsePids(stdout) {
      return String(stdout ?? '')
        .split(/\s+/)
        .map(value => value.trim())
        .filter(value => value.length > 0)
        .map(Number)
        .filter(value => Number.isInteger(value) && value > 0)
    },
    portProbe(port) {
      return `(command -v nc >/dev/null && nc -z 127.0.0.1 ${Number(port)}) || (exec 3<>/dev/tcp/127.0.0.1/${Number(port)})`
    },
    httpProbe(url) {
      return `curl -fsS -m 10 -o /dev/null ${quote(url)}`
    },
    listBackups(dir, fileName) {
      return `cd ${quote(dir)} && ls -1 ${quote(`${fileName}.bak.*`)} 2>/dev/null || true`
    },
    restore(dir, backup, fileName) {
      return `cd ${quote(dir)} && cp -p ${quote(backup)} ${quote(fileName)}`
    },
    sha256(path) {
      return `sha256sum ${quote(path)} | awk '{print $1}'`
    },
    assemble(remotePath, partPaths) {
      const parts = partPaths.map(quote).join(' ')
      return `cat ${parts} > ${quote(remotePath)} && rm -f ${parts}`
    },
  }
}

function windowsOps() {
  return {
    os: 'windows',
    defaultStartCmd: 'start.bat',
    join(dir, name) {
      return name ? win32.join(dir, name) : dir
    },
    basename(path) {
      return win32.basename(path)
    },
    precheckDir(dir) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `$dir = ${psValue(dir)}`,
        '[void][IO.Directory]::CreateDirectory($dir)',
        "if (-not (Test-Path -LiteralPath $dir -PathType Container)) { [Console]::Error.WriteLine('remote directory is not available: ' + $dir); exit 1 }",
        'exit 0',
      ].join('\n'))
    },
    backup(dir, fileName) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `$dir = ${psValue(dir)}`,
        `$name = ${psValue(fileName)}`,
        '$path = Join-Path $dir $name',
        "if (Test-Path -LiteralPath $path -PathType Leaf) {",
        "  $stamp = Get-Date -Format 'yyyyMMddHHmmss'",
        "  Copy-Item -LiteralPath $path -Destination (Join-Path $dir ($name + '.bak.' + $stamp)) -Force",
        "  Write-Output 'backed-up'",
        '} else {',
        "  Write-Output 'no-existing'",
        '}',
      ].join('\n'))
    },
    moveIntoPlace(from, to) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `Move-Item -LiteralPath ${psValue(from)} -Destination ${psValue(to)} -Force`,
      ].join('\n'))
    },
    start(dir, startCmd) {
      return windowsStartCommand(dir, startCmd)
    },
    pids(keyword) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `$keyword = ${psValue(keyword)}`,
        '$all = @(Get-CimInstance Win32_Process)',
        '$exclude = @($PID)',
        '$current = $PID',
        'for ($i = 0; $i -lt 8; $i++) {',
        '  $proc = $all | Where-Object { $_.ProcessId -eq $current } | Select-Object -First 1',
        '  if ($null -eq $proc -or $null -eq $proc.ParentProcessId -or $proc.ParentProcessId -eq 0) { break }',
        '  $current = [int]$proc.ParentProcessId',
        '  if ($exclude -contains $current) { break }',
        '  $exclude += $current',
        '}',
        '$found = @($all | Where-Object { $exclude -notcontains $_.ProcessId -and (($null -ne $_.CommandLine -and $_.CommandLine.IndexOf($keyword, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($null -ne $_.Name -and $_.Name.IndexOf($keyword, [StringComparison]::OrdinalIgnoreCase) -ge 0)) } | ForEach-Object { [string]$_.ProcessId })',
        "Write-Output ($found -join [Environment]::NewLine)",
      ].join('\n'))
    },
    parsePids(stdout) {
      return String(stdout ?? '')
        .split(/\s+/)
        .map(value => value.trim())
        .filter(value => value.length > 0)
        .map(Number)
        .filter(value => Number.isInteger(value) && value > 0)
    },
    portProbe(port) {
      const number = Number(port)
      if (!Number.isInteger(number) || number < 1 || number > 65535) {
        throw new Error(`invalid port for Windows probe: ${port}`)
      }
      return powershellCommand([
        '$client = New-Object System.Net.Sockets.TcpClient',
        'try {',
        `  $task = $client.BeginConnect('127.0.0.1', ${number}, $null, $null)`,
        '  if (-not $task.AsyncWaitHandle.WaitOne(5000)) { exit 1 }',
        '  $client.EndConnect($task)',
        '  exit 0',
        '} catch { exit 1 } finally { $client.Close() }',
      ].join('\n'))
    },
    httpProbe(url) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        'try {',
        `  $request = [System.Net.HttpWebRequest]::Create(${psValue(url)})`,
        '  $request.Proxy = New-Object System.Net.WebProxy',
        '  $request.Timeout = 10000',
        "  $request.Method = 'GET'",
        '  $response = $request.GetResponse()',
        '  $status = [int]$response.StatusCode',
        '  $response.Close()',
        '  if ($status -ge 200 -and $status -lt 300) { exit 0 }',
        "  [Console]::Error.WriteLine('HTTP status ' + $status)",
        '  exit 1',
        '} catch {',
        '  [Console]::Error.WriteLine($_.Exception.Message)',
        '  exit 1',
        '}',
      ].join('\n'))
    },
    listBackups(dir, fileName) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `$dir = ${psValue(dir)}`,
        `$prefix = ${psValue(`${fileName}.bak.`)}`,
        "if (-not (Test-Path -LiteralPath $dir -PathType Container)) { exit 0 }",
        'Get-ChildItem -LiteralPath $dir -Force | Where-Object { -not $_.PSIsContainer -and $_.Name.StartsWith($prefix, [StringComparison]::Ordinal) -and $_.Name.Length -gt $prefix.Length } | ForEach-Object { $_.Name }',
      ].join('\n'))
    },
    restore(dir, backup, fileName) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `$dir = ${psValue(dir)}`,
        `Copy-Item -LiteralPath (Join-Path $dir ${psValue(backup)}) -Destination (Join-Path $dir ${psValue(fileName)}) -Force`,
      ].join('\n'))
    },
    sha256(path) {
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `$path = ${psValue(path)}`,
        "if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { [Console]::Error.WriteLine('file not found: ' + $path); exit 1 }",
        '(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()',
      ].join('\n'))
    },
    assemble(remotePath, partPaths) {
      // uploadInParts always names chunks `<path>.part000`, `.part001`, ...
      // Rebuild those names inside PowerShell so the SSH command stays short
      // even for artifacts split into dozens of parts (cmd.exe caps a command
      // line at 8191 characters).
      const expected = index => `${remotePath}.part${String(index).padStart(3, '0')}`
      if (partPaths.some((part, index) => part !== expected(index))) {
        throw new Error('Windows part paths must use the <remotePath>.partNNN naming')
      }
      const count = partPaths.length
      return powershellCommand([
        "$ErrorActionPreference = 'Stop'",
        `$base = ${psValue(remotePath)}`,
        `$parts = @(for ($i = 0; $i -lt ${count}; $i++) { $base + '.part' + $i.ToString('000') })`,
        '$out = [IO.File]::Open($base, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)',
        'try {',
        '  foreach ($part in $parts) {',
        '    $source = [IO.File]::OpenRead($part)',
        '    try { $source.CopyTo($out) } finally { $source.Dispose() }',
        '  }',
        '} finally { $out.Dispose() }',
        'Remove-Item -LiteralPath $parts -Force',
      ].join('\n'))
    },
  }
}

const LINUX = linuxOps()
const WINDOWS = windowsOps()

/** Command builders and parsers for one target operating system. */
export function remoteOps(os) {
  return normalizeOs(os) === 'windows' ? WINDOWS : LINUX
}
