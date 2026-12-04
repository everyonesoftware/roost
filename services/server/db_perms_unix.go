//go:build linux

package main

import (
	"fmt"
	"os"
	"syscall"
)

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
func createPrivateFile(path string) error {
	f, e := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	return f.Close()
}
