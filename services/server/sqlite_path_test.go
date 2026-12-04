package main

import (
	"path/filepath"
	"testing"
)

func TestRejectsAmbiguousDatabasePath(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "roost.sqlite?unexpected")
	_, closeDB, err := openAPI(path)
	if err == nil {
		closeDB()
		t.Fatal("SQLite accepted a path containing a DSN delimiter")
	}
	if err.Error() != "database paths must not contain '?'" {
		t.Fatalf("path must be rejected before SQLite opens it: %v", err)
	}
}
