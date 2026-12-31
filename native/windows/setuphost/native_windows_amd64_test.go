//go:build windows && amd64

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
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
	fixture := `param([switch] $Install, [switch] $Uninstall, [int] $Port, [switch] $UseExplorerDesktop, [switch] $ShowFinish, [switch] $ShowProgress, [string] $SetupExecutable)
if ($env:ROOST_UNTRUSTED_FIXTURE -or $env:COR_ENABLE_PROFILING -or $env:COR_PROFILER_PATH -or $env:PSModulePath -ne "$PSHOME\Modules" -or
    $env:TEMP -ne $env:TMP -or (Get-Location).Path -ne $env:TEMP -or
    -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') { exit 90 }
if ($SetupExecutable -cne (Join-Path $PSScriptRoot "Roost's Setup.exe")) { exit 95 }
if ($Install -and -not $Uninstall -and $Port -eq 9971) {
    if (-not $UseExplorerDesktop -or -not $ShowFinish -or -not $ShowProgress) { exit 92 }
    [Console]::Write('ROOST_SETUP_')
    [Console]::WriteLine('STAGE:install')
    [Console]::WriteLine('ROOST_SETUP_STAGE:TEST_PRIVATE_VALUE')
    if (-not [Environment]::GetFolderPath('ProgramFiles') -or -not [Environment]::GetFolderPath('CommonApplicationData')) { exit 91 }
    Add-Type -TypeDefinition 'public class SetupArgumentFixture {}' -ErrorAction Stop
    Write-Host 'Roost is installed and running.'
    exit 0
}
if ($Install -and $Port -eq 9973) {
    if ($UseExplorerDesktop -or $ShowFinish -or $ShowProgress) { exit 93 }
    Write-Host 'Roost is installed and running.'
    exit 0
}
if ($Install -and $Port -eq 9974) {
    if (-not $UseExplorerDesktop -or $ShowFinish -or $ShowProgress) { exit 94 }
    Write-Host 'Roost is installed and running.'
    exit 0
}
if ($Uninstall -and -not $Install -and $Port -eq 0) {
    if (-not $ShowProgress) { exit 96 }
    Add-Type -TypeDefinition 'public class UninstallEnvironmentFixture {}' -ErrorAction Stop
    Write-Host 'Roost is not installed. Data was retained.'
    exit 0
}
if ($Port -eq 9976) {
    [Console]::WriteLine('ROOST_SETUP_ASK:update:0.1.41:0.1.42')
    if ([Console]::In.ReadLine() -cne 'yes') { Write-Host 'Roost update was canceled.'; exit 0 }
    [Console]::WriteLine('ROOST_SETUP_ASK:finish:updated')
    if ([Console]::In.ReadLine() -ceq 'open') { Write-Host 'Roost could not be opened.'; exit 0 }
    Write-Host 'Roost was updated and is running.'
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
		var stages []string
		code, report := invokePowerShell(ps, system, root, dir, bootstrap, script, item.opts, image, func(stage string) { stages = append(stages, stage) }, nil)
		if code != item.want || !strings.Contains(report, item.message) || strings.Contains(report, "TEST_PRIVATE_VALUE") {
			t.Errorf("invokePowerShell(%+v) = %d, %q; want %d and %q", item.opts, code, report, item.want, item.message)
		}
		if item.opts.port == "9971" {
			if !slices.Equal(stages, []string{"install", "TEST_PRIVATE_VALUE"}) {
				t.Errorf("unexpected interactive install stages: %q", stages)
			}
		} else if len(stages) != 0 {
			t.Errorf("unexpected progress for fixture %+v: %q", item.opts, stages)
		}
	}
	// The installer's questions are answered through its standard input.
	for _, item := range []struct {
		accept  []bool
		asked   int
		message string
	}{
		{[]bool{false}, 1, "update was canceled"},
		{[]bool{true, false}, 2, "was updated and is running"},
		{[]bool{true, true}, 2, openFailed},
	} {
		asked := 0
		ask := func(setupQuestion) bool {
			asked++
			return item.accept[asked-1]
		}
		code, report := invokePowerShell(ps, system, root, dir, bootstrap, script,
			options{port: "9976"}, image, func(string) {}, ask)
		if code != 0 || !strings.Contains(report, item.message) || asked != item.asked {
			t.Errorf("answers %v = %d, %q after %d questions", item.accept, code, report, asked)
		}
	}
}

func TestInteractiveProgressWindowUpdatesAndCloses(t *testing.T) {
	for _, dpi := range []uintptr{96, 120, 144} {
		t.Run(fmt.Sprint(dpi), func(t *testing.T) { testInteractiveProgress(t, dpi) })
	}
}

func testInteractiveProgress(t *testing.T, dpi uintptr) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	setDPI := progressUser32.NewProc("SetThreadDpiAwarenessContext")
	previous, _, _ := setDPI.Call(^uintptr(1))
	if previous != 0 {
		defer setDPI.Call(previous)
	}
	find := progressUser32.NewProc("FindWindowExW")
	visible := progressUser32.NewProc("IsWindowVisible")
	initial := windows.StringToUTF16Ptr("Waiting in the progress fixture…")
	updated := windows.StringToUTF16Ptr(markActive + "Extract files")
	title := windows.StringToUTF16Ptr("Roost Service Setup")
	parent, _, _ := find.Call(0, 0, 0, uintptr(unsafe.Pointer(title)))
	p := newSetupProgress(false)
	ready := make(chan struct{})
	go p.runAtScale(p.view(windows.UTF16PtrToString(initial)), ready, dpi)
	<-ready
	closed := false
	defer func() {
		if !closed {
			p.close()
		}
	}()
	// Find the new window by its unique child text rather than assuming there is no other installer.
	var window uintptr
	findStage := func(label *uint16) uintptr {
		child, _, _ := find.Call(window, 0, 0, uintptr(unsafe.Pointer(label)))
		return child
	}
	for {
		window, _, _ = find.Call(0, window, 0, uintptr(unsafe.Pointer(title)))
		if window == 0 || findStage(initial) != 0 {
			break
		}
	}
	if window == 0 || window == parent {
		t.Fatal("the progress fixture did not create its own window")
	}
	if shown, _, _ := visible.Call(window); shown == 0 {
		t.Fatal("progress window is not visible")
	}
	var class [64]uint16
	progressUser32.NewProc("GetClassNameW").Call(window, uintptr(unsafe.Pointer(&class[0])), uintptr(len(class)))
	if windows.UTF16ToString(class[:]) == "Static" || windows.UTF16ToString(class[:]) == "STATIC" {
		t.Fatal("the window frame must not be a text control that paints its caption again")
	}
	heading := windows.StringToUTF16Ptr("Preparing Roost")
	if findStage(heading) == 0 {
		t.Fatal("the dialog lacks a separate action heading")
	}
	p.stage("extract")
	deadline := time.Now().Add(2 * time.Second)
	for findStage(updated) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the visible window did not receive the updated stage")
		}
		time.Sleep(10 * time.Millisecond)
	}
	var frame progressRect
	progressClient.Call(window, uintptr(unsafe.Pointer(&frame)))
	track := progressTrack(window)
	if frame.right < int32(470*dpi/96) || track.bottom >= frame.bottom || track.top <= int32(100*dpi/96) {
		t.Fatalf("progress content does not fit at %d DPI: client %+v, track %+v", dpi, frame, track)
	}
	// waitFor polls until the same window shows a child with this text.
	waitFor := func(text string) uintptr {
		t.Helper()
		label := windows.StringToUTF16Ptr(text)
		deadline := time.Now().Add(2 * time.Second)
		for {
			if child := findStage(label); child != 0 {
				if shown, _, _ := visible.Call(child); shown != 0 {
					return child
				}
			}
			if time.Now().After(deadline) {
				t.Fatalf("the window did not show %q", text)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	waitHidden := func(text string) {
		t.Helper()
		child := findStage(windows.StringToUTF16Ptr(text))
		deadline := time.Now().Add(2 * time.Second)
		for child != 0 {
			if shown, _, _ := visible.Call(child); shown == 0 {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("the window did not hide %q", text)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	capture := func(name string) {
		if script := os.Getenv("ROOST_PROGRESS_CAPTURE_SCRIPT"); script != "" {
			time.Sleep(200 * time.Millisecond)
			output, err := exec.Command("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
				"-File", script, fmt.Sprint(window), fmt.Sprint(dpi), name).CombinedOutput()
			if err != nil {
				t.Fatalf("capture dialog: %v: %s", err, output)
			}
		}
	}
	send := progressUser32.NewProc("PostMessageW")
	// Closing while work is running is ignored.
	send.Call(window, 0x0010, 0, 0)

	answers := make(chan bool)
	question, _ := parseQuestion("update:0.1.78:0.1.81")
	for _, item := range []struct {
		message, wParam, lParam uintptr
		want                    bool
	}{
		{0x0111, acceptButton, 0, true},
		{0x0111, declineButton, 0, false},
		{0x0010, 0, 0, false}, // closing the window declines
	} {
		go func() { answers <- p.ask(question) }()
		waitFor(question.heading)
		waitFor("Update")
		waitFor("Cancel")
		capture("confirm")
		send.Call(window, item.message, item.wParam, item.lParam)
		select {
		case got := <-answers:
			if got != item.want {
				t.Fatalf("message %#x/%d answered %v", item.message, item.wParam, got)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("message %#x/%d did not answer the question", item.message, item.wParam)
		}
		// Do not let the next round find this question's buttons before they are hidden.
		waitHidden("Cancel")
	}
	for _, stage := range []string{"update", "stop", "backup"} {
		p.stage(stage)
	}
	waitFor(markActive + "Back up household data")
	capture("working")
	p.stage("rollback")
	waitFor("Restoring the previous version")

	reported := make(chan bool)
	go func() { reported <- p.report("The fixture update failed and was rolled back.", true) }()
	waitFor("Setup didn't finish")
	waitFor("Close")
	capture("failed")
	send.Call(window, 0x0111, declineButton, 0)
	if !<-reported {
		t.Fatal("the failure was not shown in the window")
	}

	finish, _ := parseQuestion("finish:updated")
	go func() { answers <- p.ask(finish) }()
	waitFor("Open Roost")
	capture("finish")
	send.Call(window, 0x0111, declineButton, 0)
	<-answers

	p.close()
	closed = true
	if exists, _, _ := progressUser32.NewProc("IsWindow").Call(window); exists != 0 {
		t.Fatal("installer progress window survived completion")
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
