import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
function run(command) {
  const result = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, ROOST_TEST_SCRATCH: scratch },
  });
  assert.ifError(result.error);
  return result;
}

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

test('open helper builds only a loopback URL and keeps malformed grants out of errors', { skip: !windows }, () => {
  const open = script('service-open');
  assert.ok(existsSync(open), 'the packaged Open-Roost helper must exist');
  const result = run(`. ${quote(script('service-install'))}; . ${quote(open)};
    $dir = [IO.Path]::Combine($env:ROOST_TEST_SCRATCH, 'roost-test-' + [Guid]::NewGuid());
    [void][IO.Directory]::CreateDirectory($dir);
    try {
      $path = [IO.Path]::Combine($dir, 'pending-owner-setup');
      if ((Get-RoostOpenUrl 8143 $path) -cne 'http://127.0.0.1:8143/') { throw 'bad normal URL' }
      $token = 'a' * 64;
      [IO.File]::WriteAllText($path, $token + [char]10);
      if ((Get-RoostOpenUrl 8143 $path) -cne ('http://127.0.0.1:8143/#roost-setup=' + $token)) { throw 'bad setup URL' }
      $invalid = 'sensitive-decoy';
      [IO.File]::WriteAllText($path, $invalid);
      try { [void](Get-RoostOpenUrl 8143 $path); throw 'accepted malformed grant' }
      catch { if ($_.Exception.Message -notmatch 'invalid format' -or $_.Exception.Message.Contains($invalid)) { throw } }
    } finally { [IO.Directory]::Delete($dir, $true) }`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), '');
});

test('normal browser launch refuses an unrelated loopback listener', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))}; . ${quote(script('service-open'))};
    $ast = [Management.Automation.Language.Parser]::ParseFile(${quote(script('service-open'))}, [ref]$null, [ref]$null);
    $entry = $ast.EndBlock.Statements[-1].Clauses[0].Item2.Statements;
    function Assert-RoostAdministrator {}
    function Get-RoostLayout { @{ Data = $env:ROOST_TEST_SCRATCH } }
    function Get-RoostServiceRegistration {}
    function Assert-RoostServiceRegistration {}
    function Get-RoostServiceSid { 'fixture' }
    function Get-RoostDirectorySddl {}
    function Assert-RoostDirectoryAcl {}
    function Assert-RoostPrivateFile {}
    function Get-RoostSettingsPort { 8143 }
    function Get-RoostOpenUrl { 'http://127.0.0.1:8143/' }
    function Assert-RoostListener($layout, $port, $sid) {
      if ($port -ne 8143 -or $sid -ne 'fixture') { throw 'wrong listener check arguments' }
      throw 'unrelated listener';
    }
    # Exercise entry-point decisions without loading the helpers twice or launching a browser.
    try {
      & ([scriptblock]::Create(($entry[1..($entry.Count - 2)].Extent.Text -join [Environment]::NewLine)));
      throw 'would launch browser without checking listener';
    } catch { if ($_.Exception.Message -cne 'unrelated listener') { throw } }
    exit 0`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('failed startup rolls back only settings created by this install after SCM rollback', { skip: !windows }, () => {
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
    function Get-RoostLayout { $layout }
    function Get-RoostServiceRegistration {
      if ($script:registered) { @{ Image = 'fixture'; Account = 'NT SERVICE\\Roost'; Start = 2; Type = 0x10 } }
    }
    function Invoke-RoostSc($arguments) {
      if ($arguments[0] -eq 'start') { throw 'fixture startup failure' }
      if ($arguments[0] -ne 'config') { throw 'unexpected SCM command' }
    }
    function Remove-RoostService {
      if (-not [IO.File]::Exists($layout.Settings)) { throw 'settings removed before SCM rollback' }
      if ($scenario -like 'blocked*') { throw 'fixture rollback blocked' }
      $script:registered = $false;
    }
    $dir = [IO.Path]::Combine($env:ROOST_TEST_SCRATCH, 'roost-test-' + [Guid]::NewGuid());
    try {
      $package = Join-Path $dir 'package';
      foreach ($name in 'runtime', 'backend') { [void][IO.Directory]::CreateDirectory((Join-Path $package $name)) }
      foreach ($name in 'RoostService.exe', 'runtime\\node.exe', 'backend\\service.mjs', 'service-install.ps1', 'service-open.ps1') {
        [IO.File]::WriteAllText((Join-Path $package $name), 'fixture');
      }
      foreach ($scenario in 'new', 'existing', 'blocked-new', 'blocked-existing') {
        $script:registered = $false;
        $root = Join-Path $dir $scenario;
        $state = Join-Path $root 'state';
        $data = Join-Path $state 'data';
        [void][IO.Directory]::CreateDirectory($data);
        $layout = @{ Code = (Join-Path $root 'code'); State = $state; Data = $data; Image = 'fixture';
          Settings = (Join-Path $data 'settings.json'); Database = (Join-Path $data 'roost.sqlite') };
        $databaseFiles = @($layout.Database, ($layout.Database + '-wal'), ($layout.Database + '-shm'), ($layout.Database + '-journal'));
        foreach ($file in $databaseFiles) { [IO.File]::WriteAllText($file, $file) }
        if ($scenario -like '*existing') { [IO.File]::WriteAllText($layout.Settings, '{"port":8143}') }
        try { Install-Roost $layout $package 8143 $true; throw 'startup unexpectedly succeeded' }
        catch { if ($_.Exception.Message -cne 'fixture startup failure') { throw } }
        foreach ($file in $databaseFiles) { if ([IO.File]::ReadAllText($file) -cne $file) { throw 'database bytes changed' } }
        if ($scenario -eq 'new' -and [IO.File]::Exists($layout.Settings)) { throw 'new settings stranded after rollback' }
        if ($scenario -eq 'existing' -and [IO.File]::ReadAllText($layout.Settings) -cne '{"port":8143}') { throw 'preexisting settings changed' }
        if ($scenario -like 'blocked*') {
          if (-not [IO.File]::Exists($layout.Settings)) { throw 'settings removed before SCM rollback completed' }
          # Another process releases its SCM handle before the operator retries.
          $script:registered = $false;
          Uninstall-Roost $layout;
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

test('uninstall resumes after delayed SCM deletion only with protected ownership evidence', { skip: !windows }, () => {
  const result = run(`. ${quote(script('service-install'))};
    function Get-RoostLayout { $fixed }
    function Get-RoostServiceRegistration { $script:registration }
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
