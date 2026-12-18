//go:build !windows && !linux

package server

import (
	"errors"
	"os"
)

var unsupportedPermissions = errors.New("private SQLite storage is currently supported only on Windows and Linux")

func validateStoragePath(string) error { return unsupportedPermissions }

func privateDirectory(string) error         { return unsupportedPermissions }
func privateFile(string, os.FileInfo) error { return unsupportedPermissions }
func publishDatabase(string, string) error  { return unsupportedPermissions }
