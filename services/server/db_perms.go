package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func validateDatabasePath(path string) error {
	if !filepath.IsAbs(path) {
		return errors.New("database requires an absolute filesystem path")
	}
	if strings.ContainsRune(path, '?') {
		return errors.New("database paths must not contain '?'")
	}
	return nil
}

// prepareDatabase runs before SQLite opens any account data. Only the final
// directory is created; its parent is chosen and trusted by the operator.
func prepareDatabase(path string) error {
	if err := validateDatabasePath(path); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := privateDirectory(dir); err != nil {
		return fmt.Errorf("database directory must be private (%s): %w", dir, err)
	}
	for _, name := range []string{path, path + "-journal", path + "-wal", path + "-shm"} {
		info, err := os.Lstat(name)
		if os.IsNotExist(err) {
			if name == path {
				if err = createPrivateFile(name); err != nil {
					return err
				}
			}
			continue
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("database files must be regular files: %s", name)
		}
		if err = privateFile(name, info); err != nil {
			return fmt.Errorf("database file must be private (%s): %w", name, err)
		}
	}
	return nil
}
