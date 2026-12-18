//go:build linux

package server

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

func validateStoragePath(path string) error {
	for dir := filepath.Dir(filepath.Dir(path)); ; dir = filepath.Dir(dir) {
		st, err := os.Lstat(dir)
		if err != nil {
			return err
		}
		if !st.IsDir() {
			return fmt.Errorf("database ancestor must be a directory, not a link: %s", dir)
		}
		if filepath.Dir(dir) == dir {
			return nil
		}
	}
}

func privateDirectory(path string) error {
	if err := os.Mkdir(path, 0700); err != nil && !os.IsExist(err) {
		return err
	}
	st, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !st.IsDir() {
		return fmt.Errorf("not a regular directory")
	}
	return privateFile(path, st)
}
func privateFile(_ string, st os.FileInfo) error {
	stat, ok := st.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() || st.Mode().Perm()&0077 != 0 || st.Mode().IsRegular() && stat.Nlink != 1 {
		return fmt.Errorf("must be owned by this user, have no other permissions, and not be hard linked")
	}
	return nil
}
func publishDatabase(staged, path string) error {
	// Do not use a hard link: a crash before removing the staged name would
	// leave a published database that fails the single-link permission gate.
	return unix.Renameat2(unix.AT_FDCWD, staged, unix.AT_FDCWD, path, unix.RENAME_NOREPLACE)
}
