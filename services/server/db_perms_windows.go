package main

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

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
	bits, e := windows.GetFileAttributes(p)
	if e != nil {
		return e
	}
	if bits&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || bits&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("must be a directory, not a reparse point")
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
	if file.NumberOfLinks != 1 || file.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("database files cannot be hard links or reparse points")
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
func createPrivateFile(path string) error {
	f, e := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	if e = f.Close(); e != nil {
		return e
	}
	return privateFile(path, nil)
}
