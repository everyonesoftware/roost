package server

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var diskVolume = regexp.MustCompile(`(?i)^\\Device\\HarddiskVolume[0-9]+$`)
var windowsDevice = regexp.MustCompile(`(?i)^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$`)

func validateStoragePath(path string) error {
	vol := filepath.VolumeName(path)
	if len(vol) != 2 || vol[1] != ':' || strings.ContainsAny(path[len(vol):], `<>:"|*`) {
		return errors.New("database path must be an ordinary local Windows filesystem path")
	}
	for _, part := range strings.Split(path[len(vol):], `\`) {
		stem, _, _ := strings.Cut(part, ".")
		if windowsDevice.MatchString(strings.TrimRight(stem, " ")) {
			return errors.New("database path must not use Windows device names")
		}
		if strings.TrimRight(part, " .") != part || strings.ContainsFunc(part, func(r rune) bool { return r < 32 }) {
			return errors.New("database path must not use Windows aliases or control characters")
		}
	}
	device, err := windows.UTF16PtrFromString(vol)
	if err != nil {
		return err
	}
	root, err := windows.UTF16PtrFromString(vol + `\`)
	if err != nil {
		return err
	}
	var target [4096]uint16
	var fsName [64]uint16
	if _, err := windows.QueryDosDevice(device, &target[0], uint32(len(target))); err != nil {
		return fmt.Errorf("database drive: %w", err)
	}
	if !diskVolume.MatchString(windows.UTF16ToString(target[:])) || windows.GetDriveType(root) != windows.DRIVE_FIXED {
		return errors.New("database path requires a local fixed NTFS drive (not mapped or substituted)")
	}
	if err := windows.GetVolumeInformation(root, nil, 0, nil, nil, nil, &fsName[0], uint32(len(fsName))); err != nil {
		return fmt.Errorf("database filesystem: %w", err)
	}
	if windows.UTF16ToString(fsName[:]) != "NTFS" {
		return errors.New("database path requires a local fixed NTFS drive")
	}
	var dirs []string
	for dir := filepath.Dir(filepath.Dir(path)); ; dir = filepath.Dir(dir) {
		dirs = append(dirs, dir)
		if filepath.Dir(dir) == dir {
			break
		}
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := verifyWindowsDirectory(dirs[i]); err != nil {
			return fmt.Errorf("database ancestor %s: %w", dirs[i], err)
		}
	}
	return nil
}

func verifyWindowsDirectory(path string) error {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	bits, err := windows.GetFileAttributes(p)
	if err != nil {
		return err
	}
	if bits&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || bits&(windows.FILE_ATTRIBUTE_DEVICE|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return errors.New("must be a directory, not a device or reparse point")
	}
	return verifyLongPath(path, p)
}

func verifyLongPath(path string, p *uint16) error {
	buf := make([]uint16, 32768)
	n, err := windows.GetLongPathName(p, &buf[0], uint32(len(buf)))
	if err != nil {
		return err
	}
	if n >= uint32(len(buf)) || !strings.EqualFold(path, windows.UTF16ToString(buf[:n])) {
		return errors.New("database path must not use short names or aliases")
	}
	return nil
}

func currentSID() (*windows.SID, error) {
	u, e := windows.GetCurrentProcessToken().GetTokenUser()
	if e != nil {
		return nil, e
	}
	return u.User.Sid, nil
}
func privateDirectory(path string) error {
	sid, e := currentSID()
	if e != nil {
		return e
	}
	sd, e := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;OICI;FA;;;" + sid.String() + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
	if e != nil {
		return e
	}
	p, e := windows.UTF16PtrFromString(path)
	if e != nil {
		return e
	}
	attrs := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	if e = windows.CreateDirectory(p, &attrs); e != nil && !errors.Is(e, windows.ERROR_ALREADY_EXISTS) {
		return e
	}
	if e := verifyWindowsDirectory(path); e != nil {
		return e
	}
	actual, e := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if e != nil {
		return e
	}
	if actual == nil || actual.String() != sd.String() {
		return fmt.Errorf("expected a Roost-created directory with access restricted to the current user, SYSTEM and Administrators; choose a new child directory")
	}
	return nil
}
func privateFile(path string, _ os.FileInfo) error {
	p, e := windows.UTF16PtrFromString(path)
	if e != nil {
		return e
	}
	bits, e := windows.GetFileAttributes(p)
	if e != nil {
		return e
	}
	if bits&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("reparse points are not supported")
	}
	h, e := windows.CreateFile(p, windows.FILE_READ_ATTRIBUTES, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if e != nil {
		return e
	}
	defer windows.CloseHandle(h)
	var file windows.ByHandleFileInformation
	if e := windows.GetFileInformationByHandle(h, &file); e != nil {
		return e
	}
	kind, e := windows.GetFileType(h)
	if e != nil {
		return e
	}
	if kind != windows.FILE_TYPE_DISK || file.NumberOfLinks != 1 || file.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DEVICE|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 {
		return fmt.Errorf("database files cannot be hard links or reparse points")
	}
	if e := verifyLongPath(path, p); e != nil {
		return e
	}
	sid, e := currentSID()
	if e != nil {
		return e
	}
	sd, e := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if e != nil {
		return e
	}
	if sd == nil {
		return fmt.Errorf("missing file security descriptor")
	}
	owner, _, e := sd.Owner()
	if e != nil || owner == nil || (!owner.Equals(sid) && owner.String() != "S-1-5-32-544" && owner.String() != "S-1-5-18") {
		return fmt.Errorf("unexpected database file owner")
	}
	// Files beneath the protected directory inherit three full-access ACEs.
	_, dacl, ok := strings.Cut(sd.String(), "D:")
	if !ok {
		return fmt.Errorf("missing file access rules")
	}
	dacl = strings.TrimPrefix(dacl, "AI")
	expected := "(A;ID;FA;;;" + sid.String() + ")(A;ID;FA;;;SY)(A;ID;FA;;;BA)"
	// The descriptor renderer can abbreviate well-known SIDs, including the
	// operator on some Windows service accounts. Normalize the expected form.
	normal, e := windows.SecurityDescriptorFromString("D:" + expected)
	if e != nil {
		return e
	}
	if "D:"+dacl != normal.String() {
		return fmt.Errorf("database file does not inherit the Roost directory permissions")
	}
	return nil
}
func publishDatabase(staged, path string) error {
	from, err := windows.UTF16PtrFromString(staged)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	// Same-directory NTFS move: no replacement, no copy, and no hard-link
	// interval that could trip the single-link gate after an interruption.
	return windows.MoveFileEx(from, to, windows.MOVEFILE_WRITE_THROUGH)
}
