//go:build windows && amd64

package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const privateDirectorySDDL = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"

var fixedVolume = regexp.MustCompile(`(?i)^\\Device\\HarddiskVolume[0-9]+$`)

// Hold each component without delete sharing until work using the path has
// finished. Open reparse points themselves, not their targets, and reject DOS
// device paths, aliases, substituted drives, indirect and non-NTFS storage.
type pathPins []windows.Handle

func (p *pathPins) close() {
	for i := len(*p) - 1; i >= 0; i-- {
		_ = windows.CloseHandle((*p)[i])
	}
	*p = nil
}

func (p *pathPins) add(path string, directory bool, access, sharing uint32) (windows.Handle, error) {
	return p.addPath(path, directory, access, sharing, false)
}

func (p *pathPins) addPath(path string, directory bool, access, sharing uint32, systemFile bool) (windows.Handle, error) {
	const bad = "expected a canonical local fixed NTFS path"
	fail := func(err error) (windows.Handle, error) {
		if err != nil {
			return 0, fmt.Errorf("%s: %w", bad, err)
		}
		return 0, errors.New(bad)
	}
	if len(path) < 3 || path[1:3] != `:\` || !((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) || filepath.Clean(path) != path {
		return fail(nil)
	}
	prefix := path[:3]
	root, err := windows.UTF16PtrFromString(prefix)
	if err != nil || windows.GetDriveType(root) != windows.DRIVE_FIXED {
		return fail(err)
	}
	var device [512]uint16
	if _, err := windows.QueryDosDevice(windows.StringToUTF16Ptr(prefix[:2]), &device[0], uint32(len(device))); err != nil || !fixedVolume.MatchString(windows.UTF16ToString(device[:])) {
		return fail(err)
	}
	parts := strings.Split(path[3:], `\`)
	if path == prefix {
		parts = nil
	}
	for _, part := range parts {
		if !ordinaryComponent(part) {
			return fail(nil)
		}
	}
	for i := 0; ; i++ {
		last := i == len(parts)
		wantDir := !last || directory
		flags := uint32(windows.FILE_FLAG_OPEN_REPARSE_POINT | windows.FILE_FLAG_BACKUP_SEMANTICS)
		mode := uint32(windows.FILE_READ_ATTRIBUTES)
		share := uint32(windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE)
		if last {
			mode |= access
			share = sharing
		}
		h, err := windows.CreateFile(windows.StringToUTF16Ptr(prefix), mode, share, nil, windows.OPEN_EXISTING, flags, 0)
		if err != nil {
			return fail(err)
		}
		*p = append(*p, h)
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(h, &info); err != nil {
			return fail(err)
		}
		if info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DEVICE) != 0 ||
			wantDir != (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) || (!wantDir && !systemFile && info.NumberOfLinks != 1) {
			return fail(nil)
		}
		if i == 0 {
			var format [32]uint16
			if err := windows.GetVolumeInformationByHandle(h, nil, 0, nil, nil, nil, &format[0], uint32(len(format))); err != nil || windows.UTF16ToString(format[:]) != "NTFS" {
				return fail(err)
			}
		}
		var final [32768]uint16
		n, err := windows.GetFinalPathNameByHandle(h, &final[0], uint32(len(final)), 0)
		if err != nil || n == 0 || n >= uint32(len(final)) || !strings.EqualFold(windows.UTF16ToString(final[:n]), `\\?\`+prefix) {
			return fail(err)
		}
		if last {
			return h, nil
		}
		prefix = filepath.Join(prefix, parts[i])
	}
}

func ordinaryComponent(part string) bool {
	if part == "" || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") || reservedName.MatchString(part) || shortAlias.MatchString(part) {
		return false
	}
	for _, c := range part {
		if c < 0x20 || strings.ContainsRune(`<>:"/\|?*`, c) {
			return false
		}
	}
	return true
}

// Direct children must not be writable/deletable by an unelevated principal.
// Checking only our new directory's ACL would miss parent's FILE_DELETE_CHILD.
func assertProgramFiles(h windows.Handle) error {
	bad := errors.New("Program Files does not have a trusted owner and access policy")
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return bad
	}
	owner, _, err := sd.Owner()
	if err != nil || !trustedPrincipal(owner) {
		return bad
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil {
		return bad
	}
	const fileDeleteChild = 0x40
	const writable = windows.GENERIC_ALL | windows.GENERIC_WRITE | windows.DELETE | windows.WRITE_DAC | windows.WRITE_OWNER |
		windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA | windows.FILE_WRITE_EA | windows.FILE_WRITE_ATTRIBUTES | fileDeleteChild
	for i := uint16(0); i < acl.AceCount; i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, uint32(i), &ace) != nil || ace == nil {
			return bad
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		switch ace.Header.AceType {
		case windows.ACCESS_DENIED_ACE_TYPE:
		case windows.ACCESS_ALLOWED_ACE_TYPE:
			if ace.Mask&writable != 0 && !trustedPrincipal((*windows.SID)(unsafe.Pointer(&ace.SidStart))) {
				return bad
			}
		default:
			return bad
		}
	}
	return nil
}

func trustedPrincipal(sid *windows.SID) bool {
	if sid == nil {
		return false
	}
	switch sid.String() {
	case "S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464": // SYSTEM, BA, TrustedInstaller
		return true
	default:
		return false
	}
}

func createPrivateWorkspace(programFiles string) (string, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", err
	}
	dir := filepath.Join(programFiles, ".RoostSetup-"+hex.EncodeToString(nonce[:]))
	sd, err := windows.SecurityDescriptorFromString(privateDirectorySDDL)
	if err != nil {
		return "", err
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	if err := windows.CreateDirectory(windows.StringToUTF16Ptr(dir), &sa); err != nil {
		return "", err
	}
	return dir, nil
}

func assertPrivateWorkspace(h windows.Handle) error {
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || sd.String() != privateDirectorySDDL {
		return errors.New("unexpected setup workspace owner or ACL")
	}
	return nil
}

func openSetupExecutable(p *pathPins) (*os.File, string, error) {
	path, err := os.Executable()
	if err != nil {
		return nil, "", err
	}
	h, err := p.add(path, false, windows.GENERIC_READ, windows.FILE_SHARE_READ)
	if err != nil {
		return nil, "", err
	}
	*p = (*p)[:len(*p)-1] // os.File takes ownership of the pinned file handle.
	return os.NewFile(uintptr(h), path), path, nil
}
