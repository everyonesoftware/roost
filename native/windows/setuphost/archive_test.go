package main

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

type fixtureEntry struct {
	name string
	mode fs.FileMode
	data string
}

var serviceFixture = []fixtureEntry{
	{"service-install.ps1", 0, "script fixture, not executed"},
	{"RoostTray.exe", 0, "tray"},
	{"RoostService.exe", 0, "fake PE"},
	{"runtime/node.exe", 0, "fake node"},
	{"backend/service.mjs", 0, "fixture"},
}

func makeFixture(t *testing.T, entries []fixtureEntry) []byte {
	t.Helper()
	var zipBytes bytes.Buffer
	w := zip.NewWriter(&zipBytes)
	for _, e := range entries {
		h := &zip.FileHeader{Name: e.name, Method: zip.Store}
		if e.mode != 0 {
			h.SetMode(e.mode)
		}
		member, err := w.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(member, e.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	result := append([]byte("pretend exe"), zipBytes.Bytes()...)
	result = binary.LittleEndian.AppendUint64(result, uint64(zipBytes.Len()))
	return append(result, "ROOSTSERVICEZIP1"...)
}

func fixtureArchive(t *testing.T, blob []byte) (*zip.Reader, error) {
	t.Helper()
	return setupArchive(bytes.NewReader(blob), int64(len(blob)))
}

func TestArchiveCheckAndExtract(t *testing.T) {
	z, err := fixtureArchive(t, makeFixture(t, serviceFixture))
	if err != nil {
		t.Fatal(err)
	}
	if err := unpack(z, nil); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := unpack(z, root); err != nil {
		t.Fatal(err)
	}
	for _, e := range serviceFixture {
		got, err := os.ReadFile(filepath.Join(dir, e.name))
		if err != nil || string(got) != e.data {
			t.Fatalf("%s: %q, %v", e.name, got, err)
		}
	}
	if err := unpack(z, root); err == nil {
		t.Fatal("overwrote existing files")
	}
}

func TestUnsafeZIPRejectedBeforeWriting(t *testing.T) {
	bad := []fixtureEntry{
		{"../escape", 0, "bad"}, {`backend\escape`, 0, "bad"},
		{"/escape", 0, "bad"}, {"backend/stream:ads", 0, "bad"},
		{"backend/trailing.", 0, "bad"}, {"backend/aux .txt", 0, "bad"},
		{"backend/alias~1", 0, "bad"}, {"backend/NAÏVE", 0, "bad"},
		{"backend/evil", fs.ModeSymlink | 0777, "../target"},
		{"backend/reparse", fs.ModeDevice | 0600, "bad"},
		{"BACKEND/other", 0, "bad"}, {"runtime", 0, "bad"},
		{"service-install.ps1", 0, "duplicate"}, {"runtime/node.exe/file", 0, "bad"},
	}
	for _, entry := range bad {
		t.Run(entry.name, func(t *testing.T) {
			entries := append(append([]fixtureEntry(nil), serviceFixture...), entry)
			z, err := fixtureArchive(t, makeFixture(t, entries))
			if err != nil {
				return
			}
			dir := t.TempDir()
			root, err := os.OpenRoot(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			if err := unpack(z, root); err == nil {
				t.Fatal("accepted unsafe ZIP")
			}
			files, err := os.ReadDir(dir)
			if err != nil || len(files) != 0 {
				t.Fatalf("unsafe ZIP wrote files: %v, %v", files, err)
			}
		})
	}
}

func TestArchiveRejectsBadFramingAndCRC(t *testing.T) {
	blob := makeFixture(t, serviceFixture)
	badLength := bytes.Clone(blob)
	binary.LittleEndian.PutUint64(badLength[len(badLength)-24:], ^uint64(0))
	for _, bad := range [][]byte{blob[:12], blob[:len(blob)-1], badLength, blob[len("pretend exe"):]} {
		if _, err := fixtureArchive(t, bad); err == nil {
			t.Fatal("accepted malformed overlay")
		}
	}
	idx := bytes.Index(blob, []byte(serviceFixture[0].data))
	if idx < 0 {
		t.Fatal("fixture payload not found")
	}
	blob[idx] ^= 1
	z, err := fixtureArchive(t, blob)
	if err != nil {
		t.Fatal(err)
	}
	if err := unpack(z, nil); err == nil {
		t.Fatal("accepted corrupt member")
	}
}

func TestArchiveRequiresInstallerAndTray(t *testing.T) {
	for _, missing := range []string{"service-install.ps1", "RoostTray.exe"} {
		entries := []fixtureEntry{{"service-open.ps1", 0, "retired open helper"}}
		for _, file := range serviceFixture {
			if file.name != missing {
				entries = append(entries, file)
			}
		}
		z, err := fixtureArchive(t, makeFixture(t, entries))
		if err == nil && unpack(z, nil) == nil {
			t.Errorf("accepted package without %s", missing)
		}
	}
}

func TestSetupOptions(t *testing.T) {
	for _, args := range [][]string{{"--port", "0"}, {"--port", "65536"}, {"--port", "+8080"}, {"--port", "8080", "--uninstall"}, {"--check-archive", "--uninstall"}, {"--quiet", "--quiet"}, {"--bogus"}, {"--port"}, {"--desktop-owner-current-user"}, {"--quiet", "--uninstall", "--desktop-owner-current-user"}} {
		if _, err := parseOptions(args); err == nil {
			t.Errorf("accepted %q", args)
		}
	}
	for _, args := range [][]string{nil, {"--help"}, {"--uninstall", "--quiet"}, {"--check-archive"}, {"--quiet", "--port", "9999"}, {"--quiet", "--desktop-owner-current-user"}} {
		if _, err := parseOptions(args); err != nil {
			t.Errorf("rejected %q: %v", args, err)
		}
	}
}
