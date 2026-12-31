//go:build windows && amd64

package main

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	exitUsage     = 2
	exitArchive   = 3
	exitWorkspace = 4
	exitStart     = 5
	exitWait      = 6
)

const usage = `Roost Service Setup (Windows x64)

  RoostSetup.exe [--quiet [--desktop-owner-current-user]] [--port 1-65535]
                                            Install or update the service and tray.
  RoostSetup.exe --uninstall [--quiet]       Remove the service, keep its data.
  RoostSetup.exe --check-archive             Check the embedded ZIP; do not install.
  RoostSetup.exe --help                      Show this help.

--quiet requires an already elevated terminal and shows no dialogs.
An update keeps the existing desktop owner and settings; omit --port.
--desktop-owner-current-user binds a quiet install to the elevated caller instead
of the Explorer desktop. Use it only when that account should own Roost.
`

var shellExecuteEx = windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW")
var messageBox = windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW")

const finishUnavailable = "Roost Service was installed and started. Open Roost from its tray icon."

const openFailed = "Could not open Roost on this desktop. " +
	"Use the Roost tray icon after signing in again."

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
	opts, err := parseOptions(args)
	if err != nil {
		return setupFailure(exitUsage, err.Error())
	}
	if opts.help {
		fmt.Print(usage)
		return 0
	}
	windows.SetErrorMode(windows.SEM_FAILCRITICALERRORS | windows.SEM_NOGPFAULTERRORBOX | windows.SEM_NOOPENFILEERRORBOX)
	if err := windows.SetDefaultDllDirectories(windows.LOAD_LIBRARY_SEARCH_SYSTEM32); err != nil {
		return setupFailure(exitStart, "could not restrict the DLL search path")
	}
	var progress *setupProgress
	if !opts.quiet && !opts.check {
		progress = startSetupProgress(opts.uninstall)
		defer func() { progress.close() }()
	}
	var pins pathPins
	defer pins.close()
	file, image, err := openSetupExecutable(&pins)
	if err != nil {
		return setupFailure(exitArchive, "could not securely open the setup executable"+winErrorNumber(err))
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil {
		return setupFailure(exitArchive, "could not stat the setup executable"+winErrorNumber(err))
	}
	z, err := setupArchive(file, stat.Size())
	if err != nil {
		return setupFailure(exitArchive, err.Error())
	}
	if opts.check {
		if err := unpack(z, nil); err != nil {
			return setupFailure(exitArchive, err.Error())
		}
		fmt.Println("Roost Setup: embedded service ZIP passed validation.")
		return 0
	}
	if !windows.GetCurrentProcessToken().IsElevated() {
		if opts.quiet {
			return setupFailure(int(windows.ERROR_ELEVATION_REQUIRED), "--quiet requires an already elevated process")
		}
		if err := validateMembers(z); err != nil {
			return setupFailure(exitArchive, err.Error())
		}
		// Keep the original image and its path pinned while AppInfo launches
		// the selected executable and until the elevated child terminates.
		progress.detail("Waiting for Windows approval…")
		return promptForElevation(image, args, func() { progress.close(); progress = nil })
	}
	code, message := setupElevated(z, opts, image, progress)
	if code != 0 {
		setupFailure(code, message)
	} else {
		fmt.Println("Roost Setup: " + message)
	}
	if !opts.quiet && (code != 0 || message == finishUnavailable || message == openFailed) {
		if !progress.report(message, code != 0) {
			icon := uintptr(0x40) // MB_ICONINFORMATION
			if code != 0 {
				icon = 0x10
			}
			messageBox.Call(0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(message))),
				uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Roost Service Setup"))), icon)
		}
	}
	return code
}

func setupFailure(code int, message string) int {
	fmt.Fprintf(os.Stderr, "Roost Setup: %s (exit %d).\n", message, code)
	return code
}

func winErrorNumber(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return fmt.Sprintf(" (Windows error %d)", uint32(errno))
	}
	return ""
}

// SHELLEXECUTEINFOW layout on Windows AMD64, including compiler alignment.
type shellExecuteInfo struct {
	size, mask                        uint32
	window                            windows.Handle
	verb, file, parameters, directory *uint16
	show                              int32
	instance                          windows.Handle
	idList                            uintptr
	class                             *uint16
	classKey                          windows.Handle
	hotKey                            uint32
	iconOrMonitor, process            windows.Handle
}

func promptForElevation(image string, args []string, launched func()) int {
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return setupFailure(exitStart, "could not locate the Windows system directory"+winErrorNumber(err))
	}
	var pins pathPins
	defer pins.close()
	if _, err := pins.add(system, true, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE); err != nil {
		return setupFailure(exitStart, "unsafe Windows system directory"+winErrorNumber(err))
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED|windows.COINIT_DISABLE_OLE1DDE); err != nil && err != syscall.Errno(1) {
		return setupFailure(exitStart, "could not initialize the Windows elevation request"+winErrorNumber(err))
	}
	defer windows.CoUninitialize()
	info := shellExecuteInfo{
		size: uint32(unsafe.Sizeof(shellExecuteInfo{})),
		mask: 0x00004000 | 0x00000400 | 0x00000100 | 0x00000040, // UNICODE, NO_UI, NOASYNC, NOCLOSEPROCESS
		verb: windows.StringToUTF16Ptr("runas"), file: windows.StringToUTF16Ptr(image),
		parameters: windows.StringToUTF16Ptr(windows.ComposeCommandLine(args)),
		directory:  windows.StringToUTF16Ptr(system), show: 1,
	}
	ok, _, last := shellExecuteEx.Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		if errors.Is(last, windows.ERROR_CANCELLED) {
			return setupFailure(int(windows.ERROR_CANCELLED), "elevation was canceled")
		}
		return setupFailure(exitStart, "could not request Windows elevation"+winErrorNumber(last))
	}
	if info.process == 0 {
		return setupFailure(exitWait, "Windows returned no handle for elevated Setup")
	}
	defer windows.CloseHandle(info.process)
	launched()
	if result, err := windows.WaitForSingleObject(info.process, windows.INFINITE); err != nil || result != windows.WAIT_OBJECT_0 {
		return setupFailure(exitWait, "could not wait for elevated Setup"+winErrorNumber(err))
	}
	var status uint32
	if err := windows.GetExitCodeProcess(info.process, &status); err != nil {
		return setupFailure(exitWait, "could not read the elevated Setup result"+winErrorNumber(err))
	}
	if status != 0 {
		return setupFailure(int(status), "elevated Setup failed")
	}
	return 0
}

func setupElevated(z *zip.Reader, opts options, image string, progress *setupProgress) (code int, message string) {
	var systemPins, workPins pathPins
	defer systemPins.close()
	windowsRoot, system, powershell, err := trustedPowerShell(&systemPins)
	if err != nil {
		return exitStart, "could not locate trusted 64-bit Windows PowerShell" + winErrorNumber(err)
	}
	if err := validateMembers(z); err != nil {
		return exitArchive, err.Error()
	}
	programFiles, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFilesX64, 0)
	if err != nil {
		return exitWorkspace, "could not locate Program Files" + winErrorNumber(err)
	}
	h, err := systemPins.add(programFiles, true, windows.READ_CONTROL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE)
	if err != nil {
		return exitWorkspace, "unsafe Program Files path" + winErrorNumber(err)
	}
	if err := assertProgramFiles(h); err != nil {
		return exitWorkspace, err.Error()
	}
	work, err := createPrivateWorkspace(programFiles)
	if err != nil {
		return exitWorkspace, "could not create private setup workspace" + winErrorNumber(err)
	}
	defer func() {
		progress.detail("Cleaning up temporary installer files…")
		workPins.close()
		if err := os.RemoveAll(work); err != nil {
			if code == 0 {
				code, message = exitWorkspace, "service operation succeeded, but private setup workspace cleanup failed"+winErrorNumber(err)
			} else {
				message += "; private setup workspace cleanup also failed" + winErrorNumber(err)
			}
		}
	}()
	h, err = workPins.add(work, true, windows.READ_CONTROL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE)
	if err != nil {
		return exitWorkspace, "unsafe setup workspace path" + winErrorNumber(err)
	}
	if err := assertPrivateWorkspace(h); err != nil {
		return exitWorkspace, err.Error()
	}
	pkg, temp := filepath.Join(work, "package"), filepath.Join(work, "temp")
	for _, name := range []string{pkg, temp} {
		if err := os.Mkdir(name, 0700); err != nil {
			return exitWorkspace, "could not create private setup subdirectory" + winErrorNumber(err)
		}
	}
	root, err := os.OpenRoot(pkg)
	if err != nil {
		return exitWorkspace, "could not open package directory" + winErrorNumber(err)
	}
	progress.stage("extract")
	err = unpack(z, root)
	closeErr := root.Close()
	if err != nil {
		return exitArchive, err.Error()
	}
	if closeErr != nil {
		return exitWorkspace, "could not close package directory" + winErrorNumber(closeErr)
	}
	script := filepath.Join(pkg, installer)
	if _, err := workPins.add(script, false, windows.GENERIC_READ, windows.FILE_SHARE_READ); err != nil {
		return exitWorkspace, "could not pin extracted installer script" + winErrorNumber(err)
	}
	bootstrap := filepath.Join(work, "invoke-service-install.ps1")
	if err := writeBootstrap(bootstrap); err != nil {
		return exitWorkspace, "could not create private PowerShell bootstrap" + winErrorNumber(err)
	}
	progress.stage("prepare")
	var ask func(setupQuestion) bool
	if progress != nil {
		ask = progress.ask
	}
	return invokePowerShell(powershell, system, windowsRoot, temp, bootstrap, script, opts, image,
		progress.stage, ask)
}

func trustedPowerShell(pins *pathPins) (root, system, powershell string, err error) {
	root, err = windows.GetSystemWindowsDirectory()
	if err != nil {
		return
	}
	system, err = windows.GetSystemDirectory()
	if err != nil {
		return
	}
	if !strings.EqualFold(system, filepath.Join(root, "System32")) {
		err = errors.New("unexpected system directory")
		return
	}
	powershell = filepath.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
	// Serviced Windows binaries can have NTFS hard links into WinSxS. This
	// exception is only for the OS-located binary, never the setup or archive.
	var handle windows.Handle
	handle, err = pins.addPath(powershell, false, windows.GENERIC_READ|windows.READ_CONTROL, windows.FILE_SHARE_READ, true)
	if err == nil {
		err = assertProgramFiles(handle)
	}
	return
}

// Windows PowerShell can reconstruct PSModulePath at startup. Reset it before
// executing any cmdlets from the package (or module lookups on its behalf).
const powerShellBootstrap = `param([string] $Script, [string] $ModulePath, [switch] $Uninstall, [switch] $Quiet, [switch] $CurrentDesktopOwner, [int] $Port, [string] $SetupExecutable)
$ErrorActionPreference = 'Stop'
[Environment]::SetEnvironmentVariable('PSModulePath', $ModulePath, 'Process')
$global:LASTEXITCODE = 0
try {
  if ($Uninstall) { & $Script -Uninstall -SetupExecutable $SetupExecutable -ShowProgress:(-not $Quiet) }
  else {
    $options = @{ Install = $true }
    if ($SetupExecutable) { $options.SetupExecutable = $SetupExecutable }
    if (-not $Quiet) { $options.ShowFinish = $true; $options.ShowProgress = $true }
    if (-not $CurrentDesktopOwner) { $options.UseExplorerDesktop = $true }
    if ($PSBoundParameters.ContainsKey('Port')) { $options.Port = $Port }
    & $Script @options
  }
} catch {
  [Console]::Error.WriteLine(('ROOST_SETUP_DIAGNOSTIC:{0}:{1}' -f $_.Exception.GetType().Name, [int]$_.InvocationInfo.ScriptLineNumber))
  throw
}
exit $LASTEXITCODE
`

func writeBootstrap(path string) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, writeErr := f.WriteString(powerShellBootstrap)
	return errors.Join(writeErr, f.Close())
}

func invokePowerShell(powershell, system, windowsRoot, temp, bootstrap, script string, opts options, image string,
	progress func(string), ask func(setupQuestion) bool) (int, string) {
	modules := filepath.Join(system, "WindowsPowerShell", "v1.0", "Modules")
	args := []string{"-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "RemoteSigned", "-File", bootstrap, "-Script", script, "-ModulePath", modules}
	if opts.uninstall {
		args = append(args, "-Uninstall")
	}
	if image != "" {
		// run() pins the source image against writes and deletion while the
		// elevated script copies its exact bytes to the uninstall cache.
		args = append(args, "-SetupExecutable", image)
	}
	if opts.quiet {
		args = append(args, "-Quiet")
	}
	if opts.currentDesktopOwner {
		args = append(args, "-CurrentDesktopOwner")
	}
	if opts.port != "" {
		args = append(args, "-Port", opts.port)
	}
	cmd := exec.Command(powershell, args...)
	cmd.Dir = temp
	cmd.Env = []string{
		"SystemRoot=" + windowsRoot, "WINDIR=" + windowsRoot, "SystemDrive=" + filepath.VolumeName(windowsRoot),
		"ComSpec=" + filepath.Join(system, "cmd.exe"), "PATH=" + system + ";" + windowsRoot,
		"PSModulePath=" + temp,
		"TEMP=" + temp, "TMP=" + temp, "OS=Windows_NT", "PROCESSOR_ARCHITECTURE=AMD64",
	}
	for _, folder := range []struct {
		key string
		id  *windows.KNOWNFOLDERID
	}{
		{"ProgramFiles", windows.FOLDERID_ProgramFilesX64},
		{"ProgramData", windows.FOLDERID_ProgramData},
		{"ALLUSERSPROFILE", windows.FOLDERID_ProgramData},
		{"USERPROFILE", windows.FOLDERID_Profile},
		{"LOCALAPPDATA", windows.FOLDERID_LocalAppData},
		{"APPDATA", windows.FOLDERID_RoamingAppData},
	} {
		path, err := windows.KnownFolderPath(folder.id, windows.KF_FLAG_DONT_VERIFY)
		if err != nil {
			return exitStart, "could not resolve trusted Windows folder " + folder.key + winErrorNumber(err)
		}
		cmd.Env = append(cmd.Env, folder.key+"="+path)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	output := limitedOutput{progress: progress}
	if ask != nil {
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return exitStart, "could not connect to Windows PowerShell" + winErrorNumber(err)
		}
		defer stdin.Close()
		output.question = func(text string) {
			answer := "no"
			if question, ok := parseQuestion(text); ok {
				answer = question.declineAnswer
				if ask(question) {
					answer = question.acceptAnswer
				}
			}
			// A failed write means PowerShell has exited; Run reports that.
			fmt.Fprintln(stdin, answer)
		}
	}
	cmd.Stdout, cmd.Stderr = &output, &output
	err := cmd.Run()
	var failure *exec.ExitError
	switch {
	case err == nil:
		if opts.uninstall && bytes.Contains(output.data, []byte("Roost is not installed. Data was retained.")) {
			return 0, "Roost is not installed. Data was retained."
		}
		if opts.uninstall && bytes.Contains(output.data, []byte("Roost service and program files were removed.")) {
			return 0, "Roost Service was uninstalled. Household data was retained."
		}
		if !opts.uninstall && bytes.Contains(output.data, []byte("Roost update was canceled.")) {
			return 0, "Roost update was canceled."
		}
		if !opts.uninstall && bytes.Contains(output.data, []byte("Roost was updated and is running.")) {
			return 0, "Roost Service was updated and is running."
		}
		if !opts.uninstall && bytes.Contains(output.data, []byte("Roost could not be opened")) {
			return 0, openFailed
		}
		if !opts.uninstall && bytes.Contains(output.data, []byte("Roost is installed and running.")) {
			if bytes.Contains(output.data, []byte("Roost finish screen was unavailable.")) {
				return 0, finishUnavailable
			}
			return 0, "Roost Service was installed and started."
		}
		return exitWait, "service-install.ps1 exited without confirming the operation"
	case errors.As(err, &failure):
		return failure.ExitCode(), summarizePowerShellFailure(output.data)
	default:
		return exitStart, "could not start Windows PowerShell" + winErrorNumber(err)
	}
}

// Do not print exception lines, stack traces, arbitrary archive paths, child
// environment, or PowerShell's command echo. Recognize fixed messages only.
func summarizePowerShellFailure(output []byte) string {
	for _, known := range [...]struct{ text, report string }{
		{"Roost is already registered.", "Roost is already registered; this installer supports fresh installation only"},
		{"Choose a newer Roost version", "choose a newer Roost version; the running installation was not changed"},
		{"The Roost update failed. The previous version", "the update failed; the previous version is running and household data was retained"},
		{"The Roost update failed and recovery is pending", "the update failed and recovery is pending; run the same installer again and keep the backup"},
		{"Roost was updated, but setup could not finish", "Roost is updated; run the same installer again to finish setup"},
		{"An update retains the existing Roost settings", "run Setup without install-only options to keep the existing settings and database"},
		{"Another Roost Setup operation may be running", "close other Roost installers and retry; the setup lock could not be opened"},
		{"The fixed Roost Service program directory already exists", "the Roost program directory already exists; it was not replaced"},
		{"Existing settings.json has a different port", "retained Roost settings use a different port"},
		{"is not this distribution", "the SCM registration does not belong to this Roost distribution"},
		{"Refusing unexpected owner or ACL", "the service script refused an unsafe owner or ACL"},
		{"is marked for deletion but still registered", "Roost is marked for deletion; close Services Manager and retry"},
		{"SCM operation '", "an operation against Windows Service Control Manager failed"},
		{"Could not identify one unprivileged Explorer desktop", "could not identify one unprivileged Explorer desktop in this Windows session"},
		{"A Roost tray task name is already in use", "a Roost tray task name is already in use; no task was replaced"},
		{"Roost requires UAC and an account", "Roost requires UAC and an account that supports limited scheduled tasks"},
	} {
		if bytes.Contains(output, []byte(known.text)) {
			return "service-install.ps1: " + known.report
		}
	}
	for _, line := range bytes.Split(output, []byte{'\n'}) {
		if detail, ok := strings.CutPrefix(strings.TrimSpace(string(line)), "ROOST_START_STATUS:"); ok {
			parts := strings.Split(detail, ":")
			if len(parts) == 3 {
				state, stateErr := strconv.ParseUint(parts[0], 10, 32)
				code, codeErr := strconv.ParseUint(parts[1], 10, 32)
				specific, specificErr := strconv.ParseUint(parts[2], 10, 32)
				if stateErr == nil && codeErr == nil && specificErr == nil && state >= 1 && state <= 7 {
					return fmt.Sprintf("Roost did not reach Running (SCM state %d, Win32 exit %d, service exit %d)", state, code, specific)
				}
			}
		}
		detail, ok := strings.CutPrefix(strings.TrimSpace(string(line)), "ROOST_SETUP_DIAGNOSTIC:")
		kind, number, colon := strings.Cut(detail, ":")
		if ok && colon && len(number) > 0 && len(number) <= 4 && strings.IndexFunc(number, func(r rune) bool { return r < '0' || r > '9' }) < 0 {
			switch kind {
			case "RuntimeException", "InvalidOperationException", "MethodInvocationException", "CommandNotFoundException", "UnauthorizedAccessException", "IOException", "ParameterBindingException", "ArgumentException", "Win32Exception":
				message := "service-install.ps1 failed: " + kind + " at line " + number
				if bytes.Contains(output, []byte("Could not finish rolling back Roost registration")) {
					message += "; registration rollback did not finish; retry with --uninstall"
				}
				return message
			}
		}
	}
	return "service-install.ps1 failed; no raw PowerShell output was emitted"
}

type limitedOutput struct {
	data     []byte
	progress func(string)
	question func(string)
	parsed   int
}

func (w *limitedOutput) Write(p []byte) (int, error) {
	const capBytes = 256 << 10
	if available := capBytes - len(w.data); available > 0 {
		w.data = append(w.data, p[:min(available, len(p))]...)
	}
	if w.progress != nil {
		for {
			line, _, ok := bytes.Cut(w.data[w.parsed:], []byte{'\n'})
			if !ok {
				break
			}
			w.parsed += len(line) + 1
			text := string(bytes.TrimSuffix(line, []byte{'\r'}))
			if stage, ok := strings.CutPrefix(text, "ROOST_SETUP_STAGE:"); ok {
				w.progress(stage)
			} else if text, ok := strings.CutPrefix(text, "ROOST_SETUP_ASK:"); ok && w.question != nil {
				w.question(text)
			}
		}
	}
	return len(p), nil
}
