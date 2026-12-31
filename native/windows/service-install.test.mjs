import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const scratch = process.env.TMPDIR || process.env.RUNNER_TEMP || tmpdir();
const pwsh = windows && join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const script = (name) => fileURLToPath(new URL(`./${name}.ps1`, import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
function run(command, shell = pwsh) {
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, ROOST_TEST_SCRATCH: scratch },
  });
  assert.ifError(result.error);
  return result;
}

test('hosted Setup watchdog preserves timeout diagnostics without accepting a timed-out rollback', { skip: !windows }, () => {
  const result = run(`$ErrorActionPreference = 'Stop';
    $ast = [Management.Automation.Language.Parser]::ParseFile(${quote(script('service-installer-smoke'))}, [ref]$null, [ref]$null);
    foreach ($name in 'Get-SetupTimeoutMs', 'Get-SetupTimeoutState', 'Wait-SetupProcess') {
      $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true);
      if (-not $definition) { throw "Missing watchdog contract: $name" }
      . ([scriptblock]::Create($definition.Extent.Text));
    }
    if ((Get-SetupTimeoutMs 'install-0.1.36') -ne 90000 -or (Get-SetupTimeoutMs 'startup-rollback') -lt 135000) {
      throw 'Rollback must have a compound-operation budget without relaxing fresh installation';
    }
    $Evidence = Join-Path $env:ROOST_TEST_SCRATCH ('roost-watchdog-' + [Guid]::NewGuid());
    [void][IO.Directory]::CreateDirectory($Evidence);
    function Get-Service { [Diagnostics.Process]::GetCurrentProcess() | Add-Member -NotePropertyName Status -NotePropertyValue Stopped -PassThru }
    try {
      $program = Join-Path $Evidence 'application'; $data = $Evidence;
      $workspace = $program + '.update'; $next = Join-Path $workspace 'next';
      [void][IO.Directory]::CreateDirectory($next);
      [IO.File]::WriteAllText((Join-Path $next '.upgrade-hold'), '1');
      [IO.File]::WriteAllText((Join-Path $data '.rollback-probe-proof'), 'fixture');
      $initialState = Get-SetupTimeoutState;
      if ($initialState -notmatch 'SCM state=Stopped; staged=True; staged hold=True; database snapshot=False; previous=False') { throw 'Incorrect staging evidence' }
      [IO.File]::WriteAllText((Join-Path $workspace 'database.before'), 'fixture');
      $fixture = Join-Path $Evidence 'stalled-setup.cjs';
      [IO.File]::WriteAllText($fixture, 'console.log("partial setup output"); setTimeout(() => {}, 20000);');
      $start = [Diagnostics.ProcessStartInfo]::new(${quote(process.execPath)});
      $start.UseShellExecute = $false;
      $start.RedirectStandardOutput = $true;
      $start.RedirectStandardError = $true;
      $start.ArgumentList.Add($fixture);
      $child = [Diagnostics.Process]::Start($start);
      try {
        try { Wait-SetupProcess $child 'startup-rollback' 2500; throw 'Accepted timed-out rollback' }
        catch { if ($_.Exception.Message -notmatch 'startup-rollback timed out') { throw } }
        if (-not $child.HasExited) { throw 'Timed-out child is still running' }
        $evidenceLog = [IO.File]::ReadAllText((Join-Path $Evidence 'setup-startup-rollback.log'));
        if ($evidenceLog -notmatch '2500 ms' -or $evidenceLog -notmatch 'database snapshot=True; previous=False; committed=False; rollback proof=True' -or
            $evidenceLog -notmatch 'partial setup output') { throw 'Incomplete timeout evidence' }
      } finally { if (-not $child.HasExited) { $child.Kill() }; $child.Dispose() }
    } finally { [IO.Directory]::Delete($Evidence,$true) }`, 'pwsh.exe');
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('hosted Setup watchdog waits for advancing staging but rejects a stall and caps continued progress', { skip: !windows }, () => {
  const result = run(`$ErrorActionPreference = 'Stop';
    $ast = [Management.Automation.Language.Parser]::ParseFile(${quote(script('service-installer-smoke'))}, [ref]$null, [ref]$null);
    foreach ($definition in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
      $node.Name -in @('Get-SetupCopyProgress', 'Wait-SetupProcess') }, $true)) {
      . ([scriptblock]::Create($definition.Extent.Text));
    }
    $Evidence = Join-Path $env:ROOST_TEST_SCRATCH ('roost-upgrade-watch-' + [Guid]::NewGuid());
    $program = Join-Path $Evidence 'program';
    $next = Join-Path ($program + '.update') 'next';
    [void][IO.Directory]::CreateDirectory($next);
    function Get-SetupTimeoutState { 'fixture staging state' }
    $copyProgress = (Get-Command Get-SetupCopyProgress).ScriptBlock;
    function Get-SetupCopyProgress($clock, $deadline) {
      if ($mode -eq 'late') { Start-Sleep -Milliseconds 1700; return }
      & $copyProgress $clock $deadline;
    }
    try {
      $fixture = Join-Path $Evidence 'copy.cjs';
      [IO.File]::WriteAllText($fixture, @'
const fs = require('node:fs'), path = require('node:path');
const [, , dir, mode] = process.argv;
let count = 0;
const timer = setInterval(() => {
  if (mode !== 'idle' || count < 1) fs.writeFileSync(path.join(dir, String(count)), 'fixture');
  if (mode === 'late' && count === 10) clearInterval(timer);
  if (++count === 10 && mode === 'finish') {
    fs.writeFileSync(path.join(dir, '.upgrade-hold'), '1');
    clearInterval(timer);
    setTimeout(() => {}, 900);
  }
}, 160);
'@);
      foreach ($mode in 'finish', 'idle', 'never', 'late') {
        foreach ($path in [IO.Directory]::GetFiles($next)) { [IO.File]::Delete($path) }
        $start = [Diagnostics.ProcessStartInfo]::new(${quote(process.execPath)});
        $start.UseShellExecute = $false;
        $start.RedirectStandardOutput = $true;
        $start.RedirectStandardError = $true;
        foreach ($arg in $fixture, $next, $mode) { $start.ArgumentList.Add($arg) }
        $child = [Diagnostics.Process]::Start($start);
        try {
          $timedOut = $false;
          try { $report = Wait-SetupProcess $child 'upgrade-from-0.1.39' 1300 3700 800 }
          catch { if ($_.Exception.Message -notmatch 'upgrade-from-0.1.39 timed out') { throw }; $timedOut = $true }
          if (-not $child.HasExited) { throw 'watchdog left a child running' }
          $evidenceText = [IO.File]::ReadAllText((Join-Path $Evidence 'setup-upgrade-from-0.1.39.log'));
          if ($mode -eq 'finish') {
            if ($timedOut -or $child.ExitCode -ne 0) { throw 'advancing upgrade did not finish' }
          } elseif (-not $timedOut -or ($mode -in @('idle', 'late') -and $evidenceText -notmatch 'Timed out after 1300 ms') -or
              ($mode -eq 'never' -and $evidenceText -notmatch 'Timed out after 3700 ms')) { throw "incorrect watchdog budget for $mode" }
        } finally { if (-not $child.HasExited) { $child.Kill($true) }; $child.Dispose() }
      }
    } finally { [IO.Directory]::Delete($Evidence,$true) }`, 'pwsh.exe');
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('service installer parses in Windows PowerShell and refuses unelevated mutation', { skip: !windows }, (t) => {
  const install = script('service-install');
  assert.ok(existsSync(install), 'the packaged installer must exist');
  const parsed = run(`$parseErrors = $null; [void][Management.Automation.Language.Parser]::ParseFile(${quote(install)}, [ref]$null, [ref]$parseErrors); if ($parseErrors) { $parseErrors; exit 1 }`);
  assert.equal(parsed.status, 0, parsed.stdout + parsed.stderr);
  const elevated = run('[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)');
  assert.equal(elevated.status, 0, elevated.stderr);
  if (elevated.stdout.trim() !== 'False') return t.diagnostic('No installer commands were invoked on this elevated test host.');
  for (const action of ['-Install', '-Uninstall']) {
    const result = run(`& ${quote(install)} ${action}`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Run from an elevated Windows PowerShell session/);
  }
});

test('the upgrade question names both versions and only "yes" accepts it', { skip: !windows }, () => {
  const result = run(`$ErrorActionPreference = 'Stop';
    $installer = [Management.Automation.Language.Parser]::ParseFile(${quote(script('service-install'))}, [ref]$null, [ref]$null);
    $upgrade = $installer.Find({ param($node)
      $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Update-Roost'
    }, $true);
    $prompt = @($upgrade.Body.FindAll({ param($node)
      $node -is [Management.Automation.Language.IfStatementAst] -and
      $node.Clauses[0].Item1.Extent.Text -match 'Read-RoostSetupAnswer'
    }, $true));
    if ($prompt.Count -ne 1) { throw 'Expected one upgrade question' }
    $installed = [version]'0.1.41';
    $candidate = [version]'0.1.42';
    function Read-RoostSetupAnswer($Question) { Write-Host $Question; return $answer }
    # Run the actual question without opening Setup or touching SCM.
    foreach ($answer in 'yes', 'no', $null) {
      & ([scriptblock]::Create($prompt[0].Extent.Text + "; Write-Host accepted"));
    }`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const question = 'update:0.1.41:0.1.42';
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [question, 'accepted', question, question]);
});

test('snapshot validation rejects sidecars and non-SQLite contents without modifying the source', { skip: !windows }, () => {
  const setup = `. ${quote(script('service-install'))};
    $dir = [IO.Path]::Combine($env:ROOST_TEST_SCRATCH, 'roost-test-' + [Guid]::NewGuid());
    [void][IO.Directory]::CreateDirectory($dir);
    try {
      $source = [IO.Path]::Combine($dir, 'snapshot.sqlite');
      [IO.File]::WriteAllText($source, 'not sqlite');
      $sidecar = $source + '-wal';
      [IO.File]::WriteAllText($sidecar, 'preserve');
      try { [void](Open-RoostSnapshot $source); throw 'accepted sidecar' }
      catch { if ($_.Exception.Message -notmatch 'standalone') { throw } }
      if ([IO.File]::ReadAllText($sidecar) -cne 'preserve') { throw 'sidecar changed' }
      [IO.File]::Delete($sidecar);
      try { [void](Open-RoostSnapshot $source); throw 'accepted invalid bytes' }
      catch { if ($_.Exception.Message -notmatch 'SQLite') { throw } }
      if ([IO.File]::ReadAllText($source) -cne 'not sqlite') { throw 'source changed' }
    } finally { [IO.Directory]::Delete($dir, $true) }`;
  const result = run(setup);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('a standalone SQLite snapshot is copied byte-for-byte without replacing data', { skip: !windows }, () => {
  const dir = mkdtempSync(join(scratch, 'roost-test-'));
  const snapshot = join(dir, 'backup.sqlite');
  const target = join(dir, 'roost.sqlite');
  try {
    const db = new DatabaseSync(snapshot);
    try { db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES (\'preserve\')'); }
    finally { db.close(); }
    const original = readFileSync(snapshot);
    const result = run(`. ${quote(script('service-install'))};
      $source = Open-RoostSnapshot ${quote(snapshot)};
      try {
        Publish-RoostFile ${quote(target)} $source;
        $source.Position = 0;
        try { Publish-RoostFile ${quote(target)} $source; throw 'replaced existing database' }
        catch [IO.IOException] {}
      } finally { $source.Dispose() }`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readFileSync(snapshot), original);
    assert.deepEqual(readFileSync(target), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('installer settings can be read back and are never overwritten', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $dir = [IO.Path]::Combine($env:ROOST_TEST_SCRATCH, 'roost-test-' + [Guid]::NewGuid());
    [void][IO.Directory]::CreateDirectory($dir);
    try {
      $path = [IO.Path]::Combine($dir, 'settings.json');
      $origins = @(Resolve-RoostOrigins 8143 @('https://example.test:9443/'));
      Write-RoostSettings $path 8143 '' $origins;
      $settings = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path));
      if ($settings.origins.Count -ne 1 -or $settings.origins[0] -cne 'https://example.test:9443') { throw 'wrong origins' }
      if ((Get-RoostSettingsPort $path) -ne 8143) { throw 'wrong port' }
      foreach ($invalid in 'https://example.test/path', 'http://example.test:0', 'https://127.0.0.1:8143') {
        try { [void](Resolve-RoostOrigins 8143 @($invalid)); throw 'accepted unsafe origin' }
        catch { if ($_.Exception.Message -notmatch '^(Each origin|Origins with)') { throw } }
      }
      try { Write-RoostSettings $path 8080; throw 'replaced settings' }
      catch [IO.IOException] {}
      if ((Get-RoostSettingsPort $path) -ne 8143) { throw 'settings changed' }
      if ([IO.Directory]::GetFiles($dir).Count -ne 1) { throw 'temporary files leaked' }
    } finally { [IO.Directory]::Delete($dir, $true) }`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('tray task definitions bind the exact user and fixed actions without consuming invocation parameters', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
    $layout = Get-RoostLayout $sid;
    if ($layout.Image -cnotlike "* --desktop-owner-sid $sid") { throw 'SCM owner is missing' }
    $scheduler = New-Object -ComObject 'Schedule.Service';
    $scheduler.Connect();
    $folder = $scheduler.GetFolder('\\');
    $validationName = 'Roost Validate ' + [Guid]::NewGuid().ToString('N');
    foreach ($open in @($false, $true)) {
      [xml]$xml = New-RoostTrayTaskXml $layout $open;
      $task = $xml.DocumentElement;
      if ($task.Principals.Principal.UserId -cne $sid -or $task.Principals.Principal.LogonType -cne 'InteractiveToken' -or
          $task.Principals.Principal.RunLevel -cne 'LeastPrivilege') { throw 'unsafe task principal' }
      if ($task.Actions.Exec.Command -cne $layout.Tray -or $task.Actions.Exec.WorkingDirectory -cne $layout.Code -or
          $task.Actions.Exec.Arguments -cne $(if ($open) {'--open'} else {$null})) { throw 'wrong tray action' }
      if ($open -and $task.Triggers) { throw 'Open Roost must never open at logon' }
      if (-not $open -and $task.Triggers.LogonTrigger.UserId -cne $sid) { throw 'startup is not scoped to the selected user' }
      if ($task.Settings.MultipleInstancesPolicy -cne 'Parallel') { throw 'one session can block another' }
      if ($xml.OuterXml.Contains('$(' + 'Arg0)')) { throw 'the task accepts arbitrary action arguments' }
      # TASK_VALIDATE_ONLY asks the real service to parse the XML without registering it.
      [void]$folder.RegisterTask($validationName, $xml.OuterXml, 1, $sid, $null, 3, 'O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)');
      $definition = $scheduler.NewTask(0);
      $definition.XmlText = $xml.OuterXml;
      $fixtureTask = [PSCustomObject]@{ Xml = $definition.XmlText };
      $fixtureTask | Add-Member ScriptMethod GetSecurityDescriptor { 'O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)' };
      Assert-RoostTrayTask $fixtureTask $layout $open;
      $fixtureTask.Xml = $fixtureTask.Xml.Replace($layout.Tray, 'C:\\fixture.exe');
      try { Assert-RoostTrayTask $fixtureTask $layout $open; throw 'foreign tray accepted' }
      catch { if ($_.Exception.Message -cne 'The scheduled task does not belong to this Roost installation.') { throw } }
    }
    try { $null = $folder.GetTask($validationName); throw 'validation registered a task' }
    catch { if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw } }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('installer uses the Explorer SID, never falls back when it is missing, and binds RunEx to its session', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    [void](Get-RoostExplorerDesktop); # Exercise the real read-only native selector when a desktop is available.
    $caller = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
    $script:observed = @{ Sid = 'S-1-5-21-11-22-33-1001'; Session = 4 };
    function Get-RoostExplorerDesktop { $script:observed }
    $script:limitedChecks = 0;
    function Assert-RoostLimitedTasks($sid) {
      if ($sid -cne $script:observed.Sid) { throw 'checked the wrong desktop account' }
      $script:limitedChecks++;
    }
    $desktop = Resolve-RoostDesktopOwner $true;
    if ($desktop.Session -ne 4 -or $desktop.Sid -ceq $caller) { throw 'did not select Explorer owner' }
    if ($script:limitedChecks -ne 1) { throw 'interactive setup did not preflight limited desktop launch' }
    $layout = Get-RoostLayout $desktop.Sid;
    function Get-RoostTaskFolder {}
    function Assert-RoostTrayTask {}
    function Get-RoostTrayTask($folder, $open) {
      if (-not $open) { throw 'wrong task selected' }
      $task = [PSCustomObject]@{ Enabled = $true };
      $task | Add-Member ScriptMethod RunEx { param($arg, $flags, $session, $sid)
        if ($null -ne $arg -or $flags -ne 12 -or $session -ne 4 -or $sid -cne 'S-1-5-21-11-22-33-1001') { throw 'unsafe RunEx handoff' }
        $script:launched = $true;
      };
      $task;
    }
    Invoke-RoostTrayTask $layout $desktop $true;
    if (-not $script:launched) { throw 'no RunEx handoff' }
    $script:observed = $null;
    try { Invoke-RoostTrayTask $layout $desktop $true; throw 'started without selected desktop' }
    catch { if ($_.Exception.Message -cne 'The selected Explorer desktop is no longer available.') { throw } }
    try { [void](Resolve-RoostDesktopOwner $true); throw 'accepted missing Explorer' }
    catch { if ($_.Exception.Message -notmatch 'Could not identify one unprivileged Explorer desktop') { throw } }
    $explicit = Resolve-RoostDesktopOwner $false;
    if ($explicit.Sid -cne $caller -or $explicit.Session -ne 0) { throw 'unsafe quiet fallback' }
    if ($script:limitedChecks -ne 2) { throw 'explicit headless setup must not require an interactive launch' }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('startup reports the SCM exit code as soon as the service stops', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $script:queries = 0
    function Get-RoostStartingStatus {
      $script:queries++
      if ($script:queries -eq 1) { return @{ State = 2; ExitCode = 0; SpecificCode = 0 } }
      if ($script:queries -eq 2) { return @{ State = 3; ExitCode = 0; SpecificCode = 0 } }
      if ($script:queries -eq 3) { return @{ State = 1; ExitCode = 1066; SpecificCode = 12345 } }
      throw 'startup polled again after Stopped'
    }
    try { Wait-RoostServiceRunning; throw 'startup accepted a stopped service' }
    catch { if ($_.Exception.Message -cne 'Roost startup did not reach Running (SCM state 1, Win32 exit 1066, service exit 12345).') { throw } }
    if ($script:queries -ne 3) { throw 'startup did not wait for the final stopped status' }
    function Get-RoostStartingStatus { @{ State = 4; ExitCode = 0; SpecificCode = 0 } }
    Wait-RoostServiceRunning
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('failed startup or second task registration rolls back owned tasks, service, code and only new settings', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    # Replace the static SCM registration call; never execute any real SCM mutation.
    $body = (Get-Command Install-Roost).ScriptBlock.ToString();
    if (-not $body.Contains('[RoostInstallerNative]::RegisterDisabledService($Layout.Image)')) { throw 'missing registration fixture seam' }
    Set-Item Function:\\Install-Roost ([scriptblock]::Create($body.Replace('[RoostInstallerNative]::RegisterDisabledService($Layout.Image)', '$script:registered = $true')));
    function Initialize-RoostNative {}
    function Get-RoostServiceSid {}
    function New-RoostDirectory($path) { [void][IO.Directory]::CreateDirectory($path) }
    function Set-RoostProgramOwner {}
    function Assert-RoostDirectoryAcl {}
    function Assert-RoostCodeTree {}
    function Assert-RoostPrivateFile {}
    function Assert-RoostLimitedTasks {}
    $script:fixtureFolder = [PSCustomObject]@{};
    $script:fixtureFolder | Add-Member ScriptMethod RegisterTask {
      param($name, $xml, $flags, $owner, $password, $logon, $security)
      if ($name -eq 'Roost Tray') { throw 'fixture second task failure' }
      if ($name -ne 'Roost Open Dashboard' -or $flags -ne 18 -or $logon -ne 3 -or $null -ne $password -or
          $owner -cne $script:fixtureOwned.DesktopOwnerSid) { throw 'wrong registration parameters' }
      $task = [PSCustomObject]@{ Xml = $xml; Enabled = $true; Sddl = $security };
      $task | Add-Member ScriptMethod GetSecurityDescriptor { $this.Sddl };
      $task | Add-Member ScriptMethod Stop { if ($this.Enabled) { throw 'stop before disable' } };
      $task | Add-Member ScriptMethod GetInstances { return @{ Count = 0 } };
      $script:tasks[$name] = $task;
    };
    $script:fixtureFolder | Add-Member ScriptMethod DeleteTask { param($name) $script:tasks.Remove($name) };
    function Get-RoostTaskFolder { $script:fixtureFolder }
    function Get-RoostTrayTask($folder, $open) { $script:tasks[(Get-RoostTrayTaskName $open)] }
    function Get-RoostStartingStatus { @{ State = 4; ExitCode = 0; SpecificCode = 0 } }
    function Get-RoostLayout([string] $OwnerSid) { if ($OwnerSid) { $script:fixtureOwned } else { $legacy } }
    function Get-RoostServiceRegistration {
      if ($script:registered) { @{ Image = $layout.Image; Account = 'NT SERVICE\\Roost'; Start = 2; Type = 0x10 } }
    }
    function Remove-RoostInstalledApps { if ([IO.Directory]::Exists($layout.Code)) { throw 'Installed Apps removed before code cleanup' } }
    function Invoke-RoostSc($arguments) {
      if ($arguments[0] -eq 'start') {
        if ($scenario -like 'task-*') { return }
        throw 'fixture startup failure'
      }
      if ($arguments[0] -ne 'config') { throw 'unexpected SCM command' }
    }
    function Remove-RoostService {
      if (-not [IO.File]::Exists($layout.Settings)) { throw 'settings removed before SCM rollback' }
      if ($script:tasks.Count -ne 0) { throw 'tray task remained before SCM rollback' }
      if ($scenario -like 'blocked*') { throw 'fixture rollback blocked' }
      $script:registered = $false;
    }
    $dir = [IO.Path]::Combine($env:ROOST_TEST_SCRATCH, 'roost-test-' + [Guid]::NewGuid());
    try {
      $package = Join-Path $dir 'package';
      foreach ($name in 'runtime', 'backend') { [void][IO.Directory]::CreateDirectory((Join-Path $package $name)) }
      foreach ($name in 'RoostService.exe', 'RoostTray.exe', 'runtime\\node.exe', 'backend\\service.mjs', 'service-install.ps1') {
        [IO.File]::WriteAllText((Join-Path $package $name), 'fixture');
      }
      foreach ($scenario in 'new', 'existing', 'blocked-new', 'blocked-existing', 'task-new', 'task-existing') {
        $script:registered = $false;
        $script:tasks = @{};
        $root = Join-Path $dir $scenario;
        $state = Join-Path $root 'state';
        $data = Join-Path $state 'data';
        [void][IO.Directory]::CreateDirectory($data);
        $sid = 'S-1-5-21-11-22-33-1001';
        $layout = @{ Code = (Join-Path $root 'code'); State = $state; Data = $data; Image = ('fixture --desktop-owner-sid ' + $sid); DesktopOwnerSid = $sid;
          Settings = (Join-Path $data 'settings.json'); Database = (Join-Path $data 'roost.sqlite') };
        $layout.Tray = Join-Path $layout.Code 'RoostTray.exe';
        $legacy = $layout.Clone(); $legacy.Image = 'fixture'; $legacy.DesktopOwnerSid = '';
        $script:fixtureOwned = $layout;
        $databaseFiles = @($layout.Database, ($layout.Database + '-wal'), ($layout.Database + '-shm'), ($layout.Database + '-journal'));
        foreach ($file in $databaseFiles) { [IO.File]::WriteAllText($file, $file) }
        if ($scenario -like '*existing') { [IO.File]::WriteAllText($layout.Settings, '{"port":8143}') }
        try { Install-Roost $layout $package 8143 $true; throw 'startup unexpectedly succeeded' }
        catch {
          if ($scenario -like 'task-*') {
            if ($_.Exception.GetBaseException().Message -notmatch 'fixture second task failure') { throw }
          } elseif ($_.Exception.Message -cne 'fixture startup failure') { throw }
        }
        foreach ($file in $databaseFiles) { if ([IO.File]::ReadAllText($file) -cne $file) { throw 'database bytes changed' } }
        if ($scenario -notlike 'blocked*') {
          if ($script:tasks.Count -ne 0 -or $script:registered -or [IO.Directory]::Exists($layout.Code)) { throw 'rollback left registrations or code' }
          if ($scenario -like '*new' -and [IO.File]::Exists($layout.Settings)) { throw 'new settings stranded after rollback' }
          if ($scenario -like '*existing' -and [IO.File]::ReadAllText($layout.Settings) -cne '{"port":8143}') { throw 'preexisting settings changed' }
        }
        if ($scenario -like 'blocked*') {
          if (-not [IO.File]::Exists($layout.Settings)) { throw 'settings removed before SCM rollback completed' }
          # Another process releases its SCM handle before the operator retries.
          $script:registered = $false;
          Uninstall-Roost $legacy;
          if ([IO.Directory]::Exists($layout.Code)) { throw 'program files stranded after delayed SCM rollback' }
          if ($scenario -eq 'blocked-new' -and [IO.File]::Exists($layout.Settings)) { throw 'new settings stranded after delayed SCM rollback' }
          if ($scenario -eq 'blocked-existing' -and [IO.File]::ReadAllText($layout.Settings) -cne '{"port":8143}') { throw 'preexisting settings changed on retry' }
          foreach ($file in $databaseFiles) { if ([IO.File]::ReadAllText($file) -cne $file) { throw 'database bytes changed on retry' } }
        }
      }
    } finally { [IO.Directory]::Delete($dir, $true) }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('Windows Setup only upgrades to a newer, versioned Roost release', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $dir = Join-Path $env:ROOST_TEST_SCRATCH ('roost-version-' + [Guid]::NewGuid());
    $page = Join-Path $dir 'backend\\web\\accounts.html';
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($page));
    try {
      [IO.File]::WriteAllText($page, '<meta name="roost-version" content="0.1.39">');
      $installed = Get-RoostProgramVersion $dir;
      if ($installed.ToString() -cne '0.1.39') { throw 'incorrect installed release' }
      Assert-RoostUpgradeVersion $installed ([version]'0.1.40');
      foreach ($version in '0.1.39', '0.1.38') {
        try { Assert-RoostUpgradeVersion $installed ([version]$version); throw 'accepted a non-upgrade' }
        catch { if ($_.Exception.Message -notlike '*newer Roost version*') { throw } }
      }
      [IO.File]::WriteAllText($page, '<meta name="roost-version" content="0.1.039">');
      try { Get-RoostProgramVersion $dir; throw 'accepted invalid version metadata' }
      catch { if ($_.Exception.Message -notlike '*verified Roost release version*') { throw } }
    } finally { [IO.Directory]::Delete($dir, $true) }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('update recovers interrupted commit and rollback without replaying live SQLite data', { skip: !windows }, () => {
  const root = mkdtempSync(join(scratch, 'roost-update-'));
  try {
    for (const name of ['original.sqlite', 'changed.sqlite', 'after-commit.sqlite']) {
      const db = new DatabaseSync(join(root, name));
      try { db.exec(`CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('${name}')`); }
      finally { db.close(); }
    }
    const result = run(`. ${quote(script('service-install'))};
      $testRoot = ${quote(root)};
      $owner = 'S-1-5-21-11-22-33-1001';
      function Get-RoostPendingRemoval {}
      function Get-RoostStartingStatus { @{ State = 4 } }
      function Assert-RoostPrivateFile($path) { Assert-RoostPath $path $false }
      function Protect-RoostFailedDatabaseFile($path) { Assert-RoostPath $path $false }
      function Assert-RoostDirectoryAcl($path) { Assert-RoostPath $path $true }
      function Assert-RoostCodeTree($path) {
        if ([IO.Path]::GetFileName($path) -ceq 'next') {
          if (-not [IO.File]::Exists((Join-Path $path '.upgrade-hold'))) { throw 'staged ACL walk ran before the hold marker was present' }
          $script:stageChecks++
        }
        Assert-RoostPath $path $true; Assert-RoostTree $path
      }
      function New-RoostDirectory($path) { [void][IO.Directory]::CreateDirectory($path) }
      function Set-RoostProgramOwner {}
      function Open-RoostInstalledAppsRoot([bool] $Writable) { [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $Writable) }
      function Get-RoostLayout($desktopSid) { if ($desktopSid -ceq $owner) { $script:ownedLayout } else { throw 'changed desktop owner' } }
      function Get-RoostUpdateTasks { $tasks }
      function Suspend-RoostUpdateTasks($owned) {
        if (-not $script:published) { throw 'tray suspension before launcher publication' }
        if (-not $script:retry -and $script:stageChecks -ne 1) { throw 'staging must complete exactly one full ACL walk before suspending tasks' }
        foreach ($task in $owned) { $task.Enabled = $false }
      }
      function Stop-RoostForUpdate { $script:stopped = $true }
      function Move-RoostDurably($from, $to) {
        Initialize-RoostNative;
        try { [RoostInstallerNative]::MoveDurably($from, $to) }
        catch [ComponentModel.Win32Exception] {
          if (-not $script:trayWorkingDirectory -or $from -cne $layout.Code -or $to -cne (Join-Path (Get-RoostUpgradeWorkspace $layout) 'previous') -or
              $_.Exception.GetBaseException().NativeErrorCode -ne 32) { throw }
          # Simulate the tray's locked working directory outliving the
          # scheduler instance. Release it after the first real failure.
          [Environment]::CurrentDirectory = $script:trayWorkingDirectory;
          $script:trayWorkingDirectory = $null;
          $script:observedTrayLock = $true;
          throw
        }
        if ($script:retry) { return }
        if (($scenario -eq 'rollback-quarantine' -and $to -like '*Failed update *-wal') -or
            ($scenario -eq 'rollback-restore' -and $to -ceq $layout.Database) -or
            ($scenario -eq 'commit-held' -and $to -like '*committed') -or
            ($scenario -eq 'commit-open' -and $to -like '*hold.released')) { throw 'fixture interruption after durable move' }
      }
      function Start-RoostAfterUpdate($target, [switch] $RequireHold) {
        $installed = Get-RoostProgramVersion $target.Code;
        if ($RequireHold) {
          if ((-not $script:stopped -and -not $script:retry) -or $installed -ne [version]'0.1.40') { throw 'update did not swap the stopped service before health verification' }
          if (-not [IO.File]::Exists((Join-Path $target.Code '.upgrade-hold')) -or $tasks[0].Enabled -or $tasks[1].Enabled) {
            throw 'candidate started without the traffic barrier or while a tray could run';
          }
          if (-not $script:retry) { [IO.File]::Copy((Join-Path $testRoot 'changed.sqlite'), $target.Database, $true) }
          if ($scenario -like 'rollback-*') {
            foreach ($suffix in '-journal', '-wal', '-shm') { [IO.File]::WriteAllText($target.Database + $suffix, $suffix) }
            throw 'fixture startup failure'
          }
        }
        $script:stopped = $false;
        if ($scenario -eq 'rollback-open' -and -not $script:retry) {
          [IO.File]::Copy((Join-Path $testRoot 'after-commit.sqlite'), $target.Database, $true);
          [IO.File]::WriteAllText($target.Database + '-journal', 'old app journal');
          throw 'fixture interruption after previous release started';
        }
      }
      function Register-RoostInstalledApps($target, $exe, [switch] $Replace) {
        if (-not $Replace -or $exe -cne $source) { throw 'invalid launcher publication' }
        if (-not $script:published -and ((Get-RoostProgramVersion $target.Code) -ne [version]'0.1.39' -or
            [IO.Directory]::Exists((Get-RoostUpgradeWorkspace $target)))) {
          throw 'published launcher after the upgrade began';
        }
        if ($scenario -eq 'commit-held' -and $script:published -and -not $script:retry) { throw 'fixture interruption before resuming commit' }
        $script:published = $true;
      }
      function New-FixtureProgram($dir, $version) {
        foreach ($part in 'runtime', 'backend\\web') { [void][IO.Directory]::CreateDirectory((Join-Path $dir $part)) }
        foreach ($file in 'RoostService.exe', 'RoostTray.exe', 'service-install.ps1', 'runtime\\node.exe') {
          [IO.File]::WriteAllText((Join-Path $dir $file), $version)
        }
        [IO.File]::WriteAllText((Join-Path $dir 'backend\\web\\accounts.html'), ('<meta name="roost-version" content="' + $version + '">'));
      }
      $keyPath = 'Software\\Roost-Upgrade-Fixture-' + [Guid]::NewGuid();
      [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($keyPath).Dispose();
      try {
        $package = Join-Path $testRoot 'package';
        New-FixtureProgram $package '0.1.40';
        $source = Join-Path $testRoot 'candidate.exe';
        [IO.File]::WriteAllText($source, 'fixture setup');
        foreach ($scenario in 'success', 'success-tray-draining', 'rollback-clean', 'rollback-quarantine', 'rollback-restore', 'rollback-open', 'commit-held', 'commit-open') {
          $script:stageChecks = 0;
          $dir = Join-Path $testRoot $scenario;
          $layout = @{ Code=(Join-Path $dir 'code'); State=(Join-Path $dir 'state'); Data=(Join-Path $dir 'state\\data');
            DesktopOwnerSid=$owner; Image=('fixture --desktop-owner-sid ' + $owner) };
          $layout.Database = Join-Path $layout.Data 'roost.sqlite';
          $layout.Settings = Join-Path $layout.Data 'settings.json';
          $script:ownedLayout = $layout;
          [void][IO.Directory]::CreateDirectory($layout.Data);
          $original = Join-Path $testRoot 'original.sqlite';
          [IO.File]::Copy($original, $layout.Database);
          [IO.File]::WriteAllText($layout.Settings, '{"port":8137}');
          New-FixtureProgram $layout.Code '0.1.39';
          $tasks = @([pscustomobject]@{ Enabled=$true }, [pscustomobject]@{ Enabled=$true });
          $script:stopped = $false;
          $script:published = $false;
          $script:retry = $false;
          $script:trayWorkingDirectory = $null;
          $script:observedTrayLock = $false;
          if ($scenario -eq 'success-tray-draining') {
            $script:trayWorkingDirectory = [Environment]::CurrentDirectory;
            [Environment]::CurrentDirectory = $layout.Code;
          }
          $base = $layout.Clone(); $base.Image = 'fixture';
          $registration = @{ Image=$layout.Image; Account='NT SERVICE\\Roost'; Type=0x10; Start=2 };
          try {
            [void](Update-Roost $base $registration $package $source $false);
            if ($scenario -notlike 'success*') { throw 'fixture failure did not reach installer' }
            if ($scenario -eq 'success-tray-draining' -and -not $script:observedTrayLock) { throw 'fixture did not block the first rename' }
          }
          catch {
            if ($scenario -eq 'success-tray-draining' -and $script:observedTrayLock) { throw ('first Setup did not wait for the observed tray sharing violation: ' + $_.Exception.Message) }
            if ($scenario -in @('commit-held', 'commit-open', 'rollback-quarantine', 'rollback-restore', 'rollback-open') -and
                $_.Exception.Message -match 'recovery is pending|could not finish') {
              if ($scenario -eq 'commit-open') { [IO.File]::Copy((Join-Path $testRoot 'after-commit.sqlite'), $layout.Database, $true) }
              if ([IO.File]::Exists((Join-Path $layout.Code '.upgrade-hold')) -ne ($scenario -eq 'commit-held')) { throw 'unexpected hold across interruption' }
              $script:retry = $true;
              if ((Resume-RoostUpgrade $layout $tasks (Get-RoostServiceSid) $package $source) -ne ($scenario -like 'commit-*')) {
                throw 'recovery finalized the wrong release';
              }
            } elseif ($scenario -ne 'rollback-clean' -or $_.Exception.Message -notlike '*previous version is running*') { throw }
          } finally { if ($script:trayWorkingDirectory) { [Environment]::CurrentDirectory = $script:trayWorkingDirectory } }
          $expectedDb = switch ($scenario) {
            'rollback-open' { Join-Path $testRoot 'after-commit.sqlite'; break }
            'commit-open' { Join-Path $testRoot 'after-commit.sqlite' }
            { $_ -like 'rollback-*' } { $original }
            default { Join-Path $testRoot 'changed.sqlite' }
          };
          $expectedVersion = if ($scenario -like 'rollback-*') { '0.1.39' } else { '0.1.40' };
          if ((Get-FileHash -LiteralPath $layout.Database).Hash -cne (Get-FileHash -LiteralPath $expectedDb).Hash -or
              (Get-RoostProgramVersion $layout.Code).ToString() -cne $expectedVersion -or
              [IO.File]::ReadAllText($layout.Settings) -cne '{"port":8137}' -or
              [IO.Directory]::Exists((Get-RoostUpgradeWorkspace $layout)) -or $script:stopped -or
              -not $tasks[0].Enabled -or -not $tasks[1].Enabled -or -not $script:published) {
             throw "unexpected files, data, tasks or registration after $scenario";
          }
          $saved = @([IO.Directory]::GetDirectories($layout.State, 'Failed update *'));
          if ($scenario -like 'rollback-*') {
            if ($saved.Count -ne 1 -or (Get-FileHash -LiteralPath (Join-Path $saved[0] 'roost.sqlite')).Hash -cne
                (Get-FileHash -LiteralPath (Join-Path $testRoot 'changed.sqlite')).Hash) { throw 'failed database not retained' }
            foreach ($suffix in '-journal', '-wal', '-shm') {
              if ([IO.File]::ReadAllText((Join-Path $saved[0] ('roost.sqlite' + $suffix))) -cne $suffix) { throw 'quarantined sidecar bytes changed' }
              if ($scenario -eq 'rollback-open' -and $suffix -eq '-journal') {
                if ([IO.File]::ReadAllText($layout.Database + $suffix) -cne 'old app journal') { throw 'rollback replayed after old app startup' }
              } elseif ([IO.File]::Exists($layout.Database + $suffix)) { throw 'candidate sidecar left at the live path' }
            }
          } elseif ($saved.Count -ne 0) { throw 'successful upgrade quarantined live data' }
        }
      } finally { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($keyPath, $false) }
      exit 0`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('installer operations exclude another Windows process and release the lock when the owner exits', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $dir = Join-Path $env:ROOST_TEST_SCRATCH ('roost-operation-' + [Guid]::NewGuid());
    [void][IO.Directory]::CreateDirectory($dir);
    try {
      $layout = @{ Code = (Join-Path $dir 'program') };
      $hold = Enter-RoostOperation $layout;
      try {
        $env:ROOST_TEST_OPERATION_CODE = $layout.Code;
        $child = @'
. ${quote(script('service-install'))}
try { $lock = Enter-RoostOperation @{ Code = $env:ROOST_TEST_OPERATION_CODE }; $lock.Dispose(); exit 97 }
catch { if ($_.Exception.Message -notlike 'Another Roost Setup operation*') { exit 98 } }
exit 0
'@;
        & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($child)));
        if ($LASTEXITCODE -ne 0) { throw "competing process did not honor Setup lock: $LASTEXITCODE" }
      } finally { $hold.Dispose() }
      $exitWithoutDisposal = @'
. ${quote(script('service-install'))}
$hold = Enter-RoostOperation @{ Code = $env:ROOST_TEST_OPERATION_CODE }
[Environment]::Exit(0)
'@;
      & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($exitWithoutDisposal)));
      if ($LASTEXITCODE -ne 0) { throw 'lock holder could not acquire the operation lock' }
      $retry = Enter-RoostOperation $layout;
      $retry.Dispose();
      if ([IO.Directory]::GetFileSystemEntries($dir).Length) { throw 'stale lock file remained' }
    } finally { [IO.Directory]::Delete($dir, $true) }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('upgrade readiness requires both the held dashboard and a held setup API', { skip: !windows }, async () => {
  const requests = [];
  let apiStatus = 200;
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(req.url === '/' ? 503 : req.url === '/api/v1/auth/setup' ? apiStatus : 404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const probe = () => new Promise((resolve) => {
    execFile(pwsh, ['-NoProfile', '-NonInteractive', '-Command',
      `. ${quote(script('service-install'))}; Assert-RoostHeldTraffic ${server.address().port}; exit 0`],
    { windowsHide: true, timeout: 15_000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  try {
    const openApi = await probe();
    assert.equal(openApi.error?.code, 1, openApi.stdout + openApi.stderr);
    assert.match(openApi.stderr, /did not hold normal traffic/);
    apiStatus = 503;
    const held = await probe();
    assert.ifError(held.error);
    assert.deepEqual(requests, ['/', '/api/v1/auth/setup', '/', '/api/v1/auth/setup']);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('initial Installed Apps publication completes only its own partial key', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $keyPath = 'Software\\Roost-Partial-Apps-' + [Guid]::NewGuid();
    $root = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($keyPath);
    function Open-RoostInstalledAppsRoot([bool] $Writable) { [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $Writable) }
    function Assert-RoostUninstallCache($dir, $exe) { Assert-RoostPath $dir $true; Assert-RoostPath $exe $false }
    $dir = Join-Path $env:ROOST_TEST_SCRATCH ('roost-partial-apps-' + [Guid]::NewGuid());
    $layout = @{ Code = (Join-Path $dir 'program') };
    $cache = Join-Path $dir ('Roost Uninstall-' + [Guid]::NewGuid().ToString('N'));
    [void][IO.Directory]::CreateDirectory($cache);
    $exe = Join-Path $cache 'RoostUninstall.exe';
    $source = Join-Path $dir 'setup.exe';
    [IO.File]::WriteAllText($exe, 'candidate');
    [IO.File]::WriteAllText($source, 'other release');
    $command = '"{0}" --uninstall' -f $exe;
    $key = $root.CreateSubKey('RoostService');
    try {
      try { Register-RoostInstalledApps $layout $source -Replace; throw 'claimed empty foreign key' }
      catch { if ($_.Exception.Message -notlike '*does not belong*') { throw } }
      if ($key.ValueCount -ne 0) { throw 'edited an unowned key' }
      $key.SetValue('UninstallString', $command, 'String');
      try { Register-RoostInstalledApps $layout $source -Replace; throw 'adopted different release' }
      catch { if ($_.Exception.Message -notlike '*same Roost installer*') { throw } }
      [IO.File]::Copy($exe, $source, $true);
      $key.SetValue('Publisher', 'other publisher', 'String');
      try { Register-RoostInstalledApps $layout $source -Replace; throw 'overwrote foreign metadata' }
      catch { if ($_.Exception.Message -notlike '*does not belong*') { throw } }
      if ($key.GetValue('Publisher') -cne 'other publisher') { throw 'foreign publisher changed' }
      $key.DeleteValue('Publisher');
      Register-RoostInstalledApps $layout $source -Replace;
      if ((Get-RoostRegisteredUninstaller $layout $key) -cne $exe -or $key.GetValue('NoModify') -ne 1 -or
          $key.GetValue('NoRepair') -ne 1 -or $key.ValueCount -ne 6 -or $root.SubKeyCount -ne 1) { throw 'partial publication did not finish in place' }
    } finally {
      $key.Dispose(); $root.Dispose();
      [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($keyPath, $false);
      [IO.Directory]::Delete($dir, $true);
    }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('Installed Apps keeps the native retry launcher until its owned key is removed', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $keyPath = 'Software\\Roost-Uninstall-Test-' + [Guid]::NewGuid();
    [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($keyPath).Dispose();
    function Open-RoostInstalledAppsRoot([bool] $Writable) { [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath, $Writable) }
    function New-RoostDirectory($path) { [void][IO.Directory]::CreateDirectory($path) }
    function Set-RoostProgramOwner {}
    function Assert-RoostAcl {}
    function Assert-RoostDirectoryAcl { param($path) Assert-RoostPath $path $true }
    $dir = Join-Path $env:ROOST_TEST_SCRATCH ("Roost's uninstall test " + [Guid]::NewGuid());
    $layout = @{ Code = (Join-Path $dir 'program'); State = $dir };
    function Get-RoostLayout { $layout }
    function Get-RoostServiceRegistration { throw 'pending uninstall reached SCM' }
    $data = Join-Path $dir 'data';
    [void][IO.Directory]::CreateDirectory($data);
    $sentinel = Join-Path $data 'settings.json';
    [IO.File]::WriteAllText($sentinel, 'preserve');
    $source = Join-Path $dir 'download.exe';
    [IO.File]::WriteAllText($source, 'fixture setup image');
    try {
      Register-RoostInstalledApps $layout $source;
      [IO.File]::Delete($source);
      $root = Open-RoostInstalledAppsRoot $true;
      try {
        $key = $root.OpenSubKey('RoostService', $true);
        try {
          $command = [regex]::Match($key.GetValue('UninstallString'), '^"([^"]+)" --uninstall$');
          if ($key.GetValue('DisplayName') -cne 'Roost Service' -or $key.GetValue('InstallLocation') -cne $layout.Code -or
              -not $command.Success) { throw 'wrong Installed Apps values' }
          $launcher = $command.Groups[1].Value;
          if ([IO.File]::ReadAllText($launcher) -cne 'fixture setup image') { throw 'uninstaller did not retain a copy' }
          Confirm-RoostSetupExecutable $layout $launcher $true;
          $stale = Join-Path $dir ('Roost Uninstall-' + [Guid]::NewGuid().ToString('N') + '\\RoostUninstall.exe');
          try { Confirm-RoostSetupExecutable $layout $stale $true; throw 'stale launcher was authorized' }
          catch { if ($_.Exception.Message -notlike '*not the active Roost uninstaller*') { throw } }
          $key.SetValue('Publisher', 'foreign');
          try { Remove-RoostInstalledApps $layout (Get-RoostServiceSid); throw 'foreign entry removed' }
          catch { if ($_.Exception.Message -notlike '*does not belong*') { throw } }
          if (-not [IO.File]::Exists($launcher)) { throw 'removed installed launcher on refusal' }
          $key.SetValue('Publisher', 'Everyone Software');
          $key.CreateSubKey('collision').Dispose();
        } finally { $key.Dispose() }
        try { Remove-RoostInstalledApps $layout (Get-RoostServiceSid); throw 'registry deletion unexpectedly succeeded' }
        catch { if ($_.Exception.GetBaseException() -isnot [InvalidOperationException]) { throw } }
        if (-not [IO.File]::Exists($launcher)) { throw 'failed deregistration removed the retry launcher' }
        $retry = $root.OpenSubKey('RoostService', $true);
        try {
          $retry.DeleteSubKey('collision');
          if ($env:ROOST_TEST_V39_SETUP) {
            [IO.File]::Copy($env:ROOST_TEST_V39_SETUP, $launcher, $true);
            foreach ($metadata in 'InstallLocation', 'Publisher', 'NoModify', 'NoRepair', 'DisplayName') {
              $retry.DeleteValue($metadata);
            }
          }
        } finally { $retry.Dispose() }
        [IO.File]::WriteAllText($source, 'updated setup image');
        $sync = (Get-Command Sync-RoostInstalledApps).ScriptBlock;
        $script:flushObserved = $false;
        $script:legacyRepairObserved = $false;
        function Sync-RoostInstalledApps($key) {
          if ($key.Name.EndsWith('\\RoostService')) {
            $new = Get-RoostRegisteredUninstaller $layout $key;
            if (-not [IO.File]::Exists($launcher)) { throw 'did not keep old cache until replacement was flushed' }
            if ($new -ceq $launcher) {
              if (-not $env:ROOST_TEST_V39_SETUP -or $script:flushObserved) { throw 'unexpected predecessor registration flush' }
              $script:legacyRepairObserved = $true;
            } else { $script:flushObserved = $true }
          }
          & $sync $key;
        }
        Register-RoostInstalledApps $layout $source -Replace;
        if (-not $script:flushObserved) { throw 'replacement did not flush the active key' }
        if ($env:ROOST_TEST_V39_SETUP -and -not $script:legacyRepairObserved) { throw 'legacy partial key was not repaired' }
        $updated = $root.OpenSubKey('RoostService');
        try { $active = Get-RoostRegisteredUninstaller $layout $updated } finally { $updated.Dispose() }
        if ($active -ceq $launcher -or [IO.File]::Exists($launcher) -or [IO.File]::ReadAllText($active) -cne 'updated setup image') {
            throw 'updating Installed Apps did not replace the cached launcher';
        }
        try { Confirm-RoostSetupExecutable $layout $launcher $true; throw 'old cached launcher still authorized' }
        catch { if ($_.Exception.Message -notlike '*not the active Roost uninstaller*') { throw } }
        Confirm-RoostSetupExecutable $layout $active $true;
        $pendingUpdate = Get-RoostUpgradeWorkspace $layout;
        [void][IO.Directory]::CreateDirectory($pendingUpdate);
        try { Uninstall-Roost $layout; throw 'uninstall ran during a pending update' }
        catch { if ($_.Exception.Message -notlike '*pending Roost update*') { throw } }
        [IO.Directory]::Delete($pendingUpdate);
        Remove-RoostInstalledApps $layout (Get-RoostServiceSid);
        if ($root.OpenSubKey('RoostService') -or [IO.File]::Exists($active)) { throw 'entry or launcher remained' }
        if ([IO.File]::ReadAllText($sentinel) -cne 'preserve') { throw 'retained data changed' }
      } finally { $root.Dispose() }
    } finally {
      [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($keyPath, $false);
      [IO.Directory]::Delete($dir, $true);
    }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('cleanup lets the captured installer pipes reach EOF before it removes the released executable', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    $root = Join-Path $env:ROOST_TEST_SCRATCH ("Roost's cache cleanup " + [Guid]::NewGuid());
    $dir = Join-Path $root ('Roost Uninstall-' + [Guid]::NewGuid().ToString('N'));
    $launcher = Join-Path $dir 'RoostUninstall.exe';
    $data = Join-Path $root 'settings.json';
    [void][IO.Directory]::CreateDirectory($dir);
    [IO.File]::WriteAllText($data, 'preserve');
    [IO.File]::Copy([Diagnostics.Process]::GetCurrentProcess().MainModule.FileName, $launcher);
    try {
      $hold = [IO.File]::Open($launcher, 'Open', 'Read', 'Read');
      try {
        $child = @'
. ${quote(script('service-install'))}
Remove-RoostUninstallCache $env:ROOST_TEST_CACHE_DIR $env:ROOST_TEST_CACHE_EXE
[Console]::WriteLine('cleanup launched')
'@;
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($child));
        $info = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'powershell.exe'), "-NoProfile -NonInteractive -EncodedCommand $encoded");
        $info.UseShellExecute = $false;
        $info.CreateNoWindow = $true;
        $info.RedirectStandardOutput = $true;
        $info.RedirectStandardError = $true;
        $info.EnvironmentVariables['ROOST_TEST_CACHE_DIR'] = $dir;
        $info.EnvironmentVariables['ROOST_TEST_CACHE_EXE'] = $launcher;
        $process = [Diagnostics.Process]::Start($info);
        try {
          $stdout = $process.StandardOutput.ReadToEndAsync();
          $stderr = $process.StandardError.ReadToEndAsync();
          if (-not $process.WaitForExit(8000) -or -not $stdout.Wait(2000) -or -not $stderr.Wait(2000)) { throw 'the cleanup process kept the installer output pipes open' }
          if ($process.ExitCode -ne 0 -or $stdout.Result.Trim() -cne 'cleanup launched') { throw ('fixture launch failed: ' + $stderr.Result) }
        } finally { $process.Dispose() }
        if (-not [IO.File]::Exists($launcher)) { throw 'cache vanished while its file was pinned' }
      } finally { $hold.Dispose() }
      $timer = [Diagnostics.Stopwatch]::StartNew();
      while ([IO.Directory]::Exists($dir) -and $timer.Elapsed.TotalSeconds -lt 12) { Start-Sleep -Milliseconds 100 }
      if ([IO.Directory]::Exists($dir) -or [IO.File]::ReadAllText($data) -cne 'preserve') { throw 'unexpected cleanup scope or retained cache' }
    } finally { [IO.Directory]::Delete($root, $true) }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('uninstall resumes after delayed SCM deletion only with protected ownership evidence', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    function Get-RoostLayout { $fixed }
    function Get-RoostServiceRegistration { $script:registration }
    function Remove-RoostInstalledApps {}
    function Get-RoostServiceSid { 'S-1-5-80-1-2-3-4-5' }
    function Initialize-RoostNative {}
    function New-RoostDirectory($path) { [void][IO.Directory]::CreateDirectory($path) }
    function Assert-RoostDirectoryAcl($path, $acl) {
      Assert-RoostPath $path $true;
      if ($path -eq $script:unsafePath) { throw 'fixture unsafe ACL' }
    }
    function Assert-RoostCodeTree($path, $acl) {
      Assert-RoostDirectoryAcl $path $acl;
      Assert-RoostTree $path;
    }
    function Remove-RoostService {
      if (-not [IO.Directory]::Exists($marker)) { throw 'SCM deletion attempted before recording ownership' }
      throw 'fixture SCM deletion delayed';
    }
    function Expect-Refusal($target, $reason) {
      try { Uninstall-Roost $target; throw 'unsafe removal succeeded' }
      catch { if ($_.Exception.Message -notmatch $reason) { throw } }
      if (-not [IO.File]::Exists($binary)) { throw 'program files changed on refusal' }
    }
    $dir = [IO.Path]::Combine($env:ROOST_TEST_SCRATCH, 'roost-test-' + [Guid]::NewGuid());
    $fixed = @{ Code = (Join-Path $dir 'code'); State = (Join-Path $dir 'state'); Data = (Join-Path $dir 'state\\data'); Image = 'fixture' };
    $marker = Join-Path $fixed.State '.uninstall-pending';
    $database = Join-Path $fixed.Data 'roost.sqlite';
    $binary = Join-Path $fixed.Code 'RoostService.exe';
    $junction = Join-Path $fixed.Code 'junction';
    try {
      [void][IO.Directory]::CreateDirectory($fixed.Code);
      [void][IO.Directory]::CreateDirectory($fixed.Data);
      [IO.File]::WriteAllText($binary, 'program');
      [IO.File]::WriteAllText($database, 'preserve');
      Expect-Refusal $fixed 'unverified program directory';
      $script:registration = @{ Image = 'fixture'; Account = 'NT SERVICE\\Roost'; Type = 0x10 };
      Expect-Refusal $fixed 'fixture SCM deletion delayed';
      $script:registration = $null;
      if (-not [IO.Directory]::Exists($marker)) { throw 'no protected resume evidence after delayed deletion' }
      $other = $fixed.Clone(); $other.Code = Join-Path $dir 'other';
      Expect-Refusal $other 'fixed Roost';
      foreach ($script:unsafePath in @($fixed.State, $marker, $fixed.Code)) { Expect-Refusal $fixed 'fixture unsafe ACL' }
      $script:unsafePath = $null;
      [void](New-Item -Path $junction -ItemType Junction -Target $fixed.Data);
      Expect-Refusal $fixed 'reparse point';
      [IO.Directory]::Delete($junction);
      $hold = [IO.File]::Open($binary, 'Open', 'Read', 'Read');
      try { Expect-Refusal $fixed 'access|being used' } finally { $hold.Dispose() }
      if (-not [IO.Directory]::Exists($marker)) { throw 'resume evidence discarded before removal' }
      Uninstall-Roost $fixed;
      if ([IO.Directory]::Exists($fixed.Code) -or [IO.Directory]::Exists($marker)) { throw 'resumed removal incomplete' }
      if ([IO.File]::ReadAllText($database) -cne 'preserve') { throw 'data changed' }
    } finally {
      if ((Get-RoostAttributes $junction) -ne -1) { [IO.Directory]::Delete($junction) }
      [IO.Directory]::Delete($dir, $true);
    }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('native directory creation applies its exact ACL and rejects a reparse-point path', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))}; Initialize-RoostNative;
    $layout = Get-RoostLayout;
    if ($layout.Image -cne ('"' + $layout.Code + '\\RoostService.exe" --name Roost --data-dir "' + $layout.Data + '"')) { throw 'SCM argv is incorrect' }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value;
    $dir = [IO.Path]::Combine($env:ROOST_TEST_SCRATCH, 'roost-test-' + [Guid]::NewGuid());
    $target = [IO.Path]::Combine($dir, 'data');
    $junction = [IO.Path]::Combine($dir, 'junction');
    [void][IO.Directory]::CreateDirectory($dir);
    try {
      $acl = Get-RoostDirectorySddl Data $sid;
      New-RoostDirectory $target $acl $false;
      Assert-RoostDirectoryAcl $target $acl;
      $file = [IO.Path]::Combine($target, 'settings.json');
      Write-RoostSettings $file 8080;
      Assert-RoostPrivateFile $file $sid;
      $child = [IO.Path]::Combine($target, 'child');
      [void][IO.Directory]::CreateDirectory($child);
      $nested = [IO.Path]::Combine($child, 'code');
      [IO.File]::WriteAllText($nested, 'fixture');
      Assert-RoostCodeTree $target $acl;
      $fileAcl = [IO.File]::GetAccessControl($nested);
      $fileAcl.SetAccessRuleProtection($true, $true);
      [IO.File]::SetAccessControl($nested, $fileAcl);
      try { Assert-RoostCodeTree $target $acl; throw 'accepted non-inherited code file ACL' }
      catch { if ($_.Exception.Message -notmatch 'unexpected owner or ACL') { throw } }
      try { New-RoostDirectory $target $acl $false; throw 'reused existing folder' }
      catch [ComponentModel.Win32Exception] { if ($_.Exception.NativeErrorCode -ne 183) { throw } }
      [void](New-Item -Path $junction -ItemType Junction -Target $target);
      try { Assert-RoostDirectoryAcl $junction $acl; throw 'accepted junction' }
      catch { if ($_.Exception.Message -notmatch 'reparse point') { throw } }
    } finally {
      if ((Get-RoostAttributes $junction) -ne -1) { [IO.Directory]::Delete($junction) }
      [IO.Directory]::Delete($dir, $true)
    }`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
