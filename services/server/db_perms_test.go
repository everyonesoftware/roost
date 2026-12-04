package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateDatabaseDirectory(t *testing.T) {
	root := t.TempDir()
	shared := filepath.Join(root, "shared")
	if e := os.Mkdir(shared, 0755); e != nil {
		t.Fatal(e)
	}
	if e := os.Chmod(shared, 0755); e != nil {
		t.Fatal(e)
	}
	if e := prepareDatabase(filepath.Join(shared, "roost.sqlite")); e == nil {
		t.Fatal("accepted a shared database directory")
	}
	path := filepath.Join(root, "private", "roost.sqlite")
	if e := prepareDatabase(path); e != nil {
		t.Fatal(e)
	}
	h, closeDB, e := openAPI(path)
	if e != nil {
		t.Fatal(e)
	}
	setupOwner(t, h)
	if e = closeDB(); e != nil {
		t.Fatal(e)
	}
	if e = prepareDatabase(path); e != nil {
		t.Fatal(e)
	}
	// A linked database is not an acceptable way to import an older copy.
	linked := filepath.Join(filepath.Dir(path), "linked.sqlite")
	if e = os.Link(path, linked); e != nil {
		t.Fatal(e)
	}
	if e = prepareDatabase(linked); e == nil {
		t.Fatal("accepted a hard-linked database")
	}
}
