package server

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestWindowsRefusesDatabaseBeneathJunction(t *testing.T) {
	root := t.TempDir()
	actual := filepath.Join(root, "actual")
	if err := os.Mkdir(actual, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "alias")
	if out, err := exec.Command(filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe"), "/d", "/c", "mklink", "/J", alias, actual).CombinedOutput(); err != nil {
		t.Fatalf("create disposable junction: %v: %s", err, out)
	}
	path := filepath.Join(alias, "preview", "roost.sqlite")
	startError(t, path, "reparse point")
	if _, err := os.Stat(filepath.Join(actual, "preview")); !os.IsNotExist(err) {
		t.Fatalf("preview accessed the junction target: %v", err)
	}
}

func TestWindowsRefusesReservedDeviceName(t *testing.T) {
	startError(t, filepath.Join(t.TempDir(), "private", "NUL.sqlite"), "database path must not use Windows device names")
}
