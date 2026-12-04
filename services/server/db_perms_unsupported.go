//go:build !windows && !linux

package main

import (
	"errors"
	"os"
)

var unsupportedPermissions = errors.New("private SQLite storage is currently supported only on Windows and Linux")

func privateDirectory(string) error         { return unsupportedPermissions }
func privateFile(string, os.FileInfo) error { return unsupportedPermissions }
func createPrivateFile(string) error        { return unsupportedPermissions }
