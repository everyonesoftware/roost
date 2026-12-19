//go:build windows && amd64

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWin32SetupPrerequisites(t *testing.T) {
	if s, p := unsafe.Sizeof(shellExecuteInfo{}), unsafe.Offsetof(shellExecuteInfo{}.process); s != 112 || p != 104 {
		t.Fatalf("unexpected SHELLEXECUTEINFOW layout: size %d, process at %d", s, p)
	}
	var pins pathPins
	defer pins.close()
	if _, _, _, err := trustedPowerShell(&pins); err != nil {
		t.Fatal(err)
	}
	programFiles, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFilesX64, 0)
	if err != nil {
		t.Fatal(err)
	}
	h, err := pins.add(programFiles, true, windows.READ_CONTROL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE)
	if err != nil {
		t.Fatal(err)
	}
	if err := assertProgramFiles(h); err != nil {
		t.Fatal(err)
	}
}

func TestWindowsPathPinRejectsHardlinksAndAliases(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "Ordinary Setup Fixture.exe")
	if err := os.WriteFile(file, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	var pins pathPins
	if _, err := pins.add(file, false, windows.GENERIC_READ, windows.FILE_SHARE_READ); err != nil {
		pins.close()
		t.Fatal(err)
	}
	if err := os.Remove(file); err == nil {
		pins.close()
		t.Fatal("pinned file was deleted")
	}
	pins.close()
	link := filepath.Join(dir, "another.exe")
	if err := os.Link(file, link); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{file, `\\?\` + file, file + ".", file + ":extra", dir + `\..\fixture.exe`} {
		_, err := pins.add(bad, false, windows.GENERIC_READ, windows.FILE_SHARE_READ)
		pins.close()
		if err == nil {
			t.Errorf("accepted unsafe path: %q", bad)
		}
	}
}

func TestWindowsPowerShellInvocation(t *testing.T) {
	var pins pathPins
	defer pins.close()
	root, system, ps, err := trustedPowerShell(&pins)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("ROOST_UNTRUSTED_FIXTURE", "not inherited")
	t.Setenv("PSModulePath", `C:\untrusted\fixture-modules`)
	dir := t.TempDir()
	script := filepath.Join(dir, "service fixture.ps1")
	bootstrap := filepath.Join(dir, "invoke fixture.ps1")
	if err := writeBootstrap(bootstrap); err != nil {
		t.Fatal(err)
	}
	t.Setenv("COR_ENABLE_PROFILING", "1")
	t.Setenv("COR_PROFILER_PATH", filepath.Join(dir, "not-a-profiler.dll"))
	image := filepath.Join(dir, "Roost's Setup.exe")
	fixture := `param([switch] $Install, [switch] $Uninstall, [int] $Port, [switch] $UseExplorerDesktop, [switch] $ShowFinish, [string] $SetupExecutable)
if ($env:ROOST_UNTRUSTED_FIXTURE -or $env:COR_ENABLE_PROFILING -or $env:COR_PROFILER_PATH -or $env:PSModulePath -ne "$PSHOME\Modules" -or
    $env:TEMP -ne $env:TMP -or (Get-Location).Path -ne $env:TEMP -or
    -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') { exit 90 }
if ($SetupExecutable -cne (Join-Path $PSScriptRoot "Roost's Setup.exe")) { exit 95 }
if ($Install -and -not $Uninstall -and $Port -eq 9971) {
    if (-not $UseExplorerDesktop -or -not $ShowFinish) { exit 92 }
    if (-not [Environment]::GetFolderPath('ProgramFiles') -or -not [Environment]::GetFolderPath('CommonApplicationData')) { exit 91 }
    Add-Type -TypeDefinition 'public class SetupArgumentFixture {}' -ErrorAction Stop
    Write-Host 'Roost is installed and running.'
    exit 0
}
if ($Install -and $Port -eq 9973) {
    if ($UseExplorerDesktop -or $ShowFinish) { exit 93 }
    Write-Host 'Roost is installed and running.'
    exit 0
}
if ($Install -and $Port -eq 9974) {
    if (-not $UseExplorerDesktop -or $ShowFinish) { exit 94 }
    Write-Host 'Roost is installed and running.'
    exit 0
}
if ($Uninstall -and -not $Install -and $Port -eq 0) {
    Add-Type -TypeDefinition 'public class UninstallEnvironmentFixture {}' -ErrorAction Stop
    Write-Host 'Roost is not installed. Data was retained.'
    exit 0
}
if ($Port -eq 9972) { Write-Host 'output containing TEST_PRIVATE_VALUE'; exit 17 }
if ($Port -eq 9975) { [Console]::Error.WriteLine('ROOST_START_STATUS:1:1307:0'); Write-Host 'TEST_PRIVATE_VALUE'; exit 1 }
exit 0
`
	if err := os.WriteFile(script, []byte(fixture), 0600); err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		opts    options
		want    int
		message string
	}{
		{options{port: "9971"}, 0, "installed and started"},
		{options{port: "9973", quiet: true, currentDesktopOwner: true}, 0, "installed and started"},
		{options{port: "9974", quiet: true}, 0, "installed and started"},
		{options{uninstall: true}, 0, "not installed"},
		{options{port: "9972"}, 17, "no raw PowerShell output"},
		{options{port: "9975"}, 1, "SCM state 1, Win32 exit 1307, service exit 0"},
		{options{}, exitWait, "without confirming"},
	} {
		code, report := invokePowerShell(ps, system, root, dir, bootstrap, script, item.opts, image)
		if code != item.want || !strings.Contains(report, item.message) || strings.Contains(report, "TEST_PRIVATE_VALUE") {
			t.Errorf("invokePowerShell(%+v) = %d, %q; want %d and %q", item.opts, code, report, item.want, item.message)
		}
	}
}

func TestElevatedPrivateWorkspace(t *testing.T) {
	if !windows.GetCurrentProcessToken().IsElevated() {
		t.Skip("already-elevated token required; will not prompt")
	}
	programFiles, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFilesX64, 0)
	if err != nil {
		t.Fatal(err)
	}
	var pins pathPins
	defer pins.close()
	h, err := pins.add(programFiles, true, windows.READ_CONTROL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE)
	if err != nil {
		t.Fatal(err)
	}
	if err := assertProgramFiles(h); err != nil {
		t.Fatal(err)
	}
	dir, err := createPrivateWorkspace(programFiles)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := os.RemoveAll(dir); err != nil {
			t.Error(err)
		}
	}()
	var workspacePins pathPins
	defer workspacePins.close()
	h, err = workspacePins.add(dir, true, windows.READ_CONTROL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE)
	if err != nil {
		t.Fatal(err)
	}
	if err := assertPrivateWorkspace(h); err != nil {
		t.Fatal(err)
	}
}
