package server

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func startError(t *testing.T, path, want string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if _, _, err := Start(ctx, 0, path, webFixture, testSetupToken); err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("start with %q: got %v, want error containing %q", path, err, want)
	}
}

// database/sql consults Done when beginning the first transaction, after
// storage preflight. Fire once, without sleeps or a production test hook.
type firstDatabaseDone struct {
	context.Context
	once sync.Once
	fire func()
}

func (ctx *firstDatabaseDone) Done() <-chan struct{} {
	ctx.once.Do(ctx.fire)
	return ctx.Context.Done()
}

func TestPreviewFirstInitializationCanRetryAfterCancellation(t *testing.T) {
	path := testPath(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	startup := &firstDatabaseDone{Context: ctx, fire: cancel}
	if _, _, err := Start(startup, 0, path, webFixture, testSetupToken); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled start: got %v, want context.Canceled", err)
	}
	for _, suffix := range []string{"", "-journal", "-wal", "-shm"} {
		if _, err := os.Lstat(path + suffix); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("canceled initialization left %q: %v", path+suffix, err)
		}
	}
	if files, err := os.ReadDir(filepath.Dir(path)); err != nil || len(files) != 0 {
		t.Errorf("canceled initialization left staged files: %v, %v", files, err)
	}

	url, stop := startTest(t, path)
	setupOwnerTest(t, url)
	stop()
	_, stop = startTest(t, path)
	stop()
}

func TestPreviewFirstInitializationPreservesAbandonedCandidate(t *testing.T) {
	path := testPath(t)
	dir := filepath.Dir(path)
	if err := privateDirectory(dir); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(dir, ".roost-init-1234567890.sqlite")
	const contents = "abandoned candidate"
	for _, suffix := range []string{"", "-journal"} {
		if err := os.WriteFile(stale+suffix, []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	_, stop := startTest(t, path)
	stop()
	for _, suffix := range []string{"", "-journal"} {
		if got, err := os.ReadFile(stale + suffix); err != nil || string(got) != contents {
			t.Fatalf("abandoned candidate%s changed: %q, %v", suffix, got, err)
		}
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 3 {
		t.Fatalf("expected final database and untouched abandoned files: %v, %v", files, err)
	}
}

func TestPreviewFirstInitializationLosesDestinationRaceWithoutClobbering(t *testing.T) {
	for _, suffix := range []string{"", "-journal", "-wal", "-shm"} {
		t.Run("database"+suffix, func(t *testing.T) {
			path := testPath(t)
			target := path + suffix
			const sentinel = "competing storage bytes"
			var insertErr error
			startup := &firstDatabaseDone{Context: context.Background(), fire: func() {
				f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
				if err != nil {
					insertErr = err
					return
				}
				_, err = f.WriteString(sentinel)
				insertErr = errors.Join(err, f.Close())
			}}
			db, err := openDatabase(startup, path)
			if db != nil {
				_ = db.Close()
			}
			if insertErr != nil {
				t.Fatalf("competing file could not claim previously free destination: %v", insertErr)
			}
			want := incompatibleDatabase
			if suffix == "" {
				want = os.ErrExist
			}
			if !errors.Is(err, want) {
				t.Fatalf("startup after competing write: got %v, want %v", err, want)
			}
			if data, err := os.ReadFile(target); err != nil || string(data) != sentinel {
				t.Fatalf("competing file changed: %q, %v", data, err)
			}
			if files, err := os.ReadDir(filepath.Dir(path)); err != nil || len(files) != 1 {
				t.Fatalf("expected only competing file, got %v, %v", files, err)
			}
		})
	}
}

func TestPreviewDatabaseProtection(t *testing.T) {
	t.Run("unprotected directory", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "shared")
		if err := os.Mkdir(dir, 0755); err != nil {
			t.Fatal(err)
		}
		startError(t, filepath.Join(dir, "roost.sqlite"), "database directory must be private")
	})
	t.Run("hard link", func(t *testing.T) {
		path := testPath(t)
		_, stop := startTest(t, path)
		stop()
		alias := filepath.Join(filepath.Dir(path), "alias.sqlite")
		if err := os.Link(path, alias); err != nil {
			t.Fatal(err)
		}
		startError(t, alias, "database file must be private")
	})
	t.Run("ambiguous path", func(t *testing.T) { startError(t, testPath(t)+"?unsafe", "database path") })
}

func TestPreviewRejectsNodeDatabaseWithoutChangingIt(t *testing.T) {
	path := testPath(t)
	_, stop := startTest(t, path)
	stop()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID;
 CREATE TABLE roost_config (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL);
 INSERT INTO "user" VALUES ('isolated-fixture','owner');`)
	if closeErr := db.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	const sidecarData = "legacy sidecar bytes"
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		if err := os.WriteFile(path+suffix, []byte(sidecarData), 0600); err != nil {
			t.Fatal(err)
		}
	}
	startError(t, path, "incompatible database")
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("rejected database bytes changed")
	}
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		if data, err := os.ReadFile(path + suffix); err != nil || string(data) != sidecarData {
			t.Fatalf("rejected database sidecar %s changed: %q, %v", suffix, data, err)
		}
	}
}

func TestPreviewRejectsChangedSchema(t *testing.T) {
	path := testPath(t)
	_, stop := startTest(t, path)
	stop()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE unexpected (value TEXT)`)
	if closeErr := db.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	startError(t, path, "incompatible database")
}

func TestPreviewRejectsPendingWALWithoutChangingStorage(t *testing.T) {
	path := testPath(t)
	_, stop := startTest(t, path)
	stop()
	source := filepath.Join(filepath.Dir(path), "wal-fixture.sqlite")
	initial, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, initial, 0600); err != nil {
		t.Fatal(err)
	}
	writer, err := sql.Open("sqlite", source)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err := writer.Exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE unexpected (value TEXT)`); err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		data, err := os.ReadFile(source + suffix)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path+suffix, data, 0600); err != nil {
			t.Fatal(err)
		}
		files[suffix] = data
	}
	startError(t, path, "incompatible database")
	for suffix, before := range files {
		if after, err := os.ReadFile(path + suffix); err != nil || !bytes.Equal(after, before) {
			t.Errorf("rejection changed database file %q (read error: %v)", suffix, err)
		}
	}
}

func TestPreviewDefaultDoesNotUseLivePath(t *testing.T) {
	root := t.TempDir()
	t.Setenv("APPDATA", root)
	t.Setenv("XDG_CONFIG_HOME", root)
	live := filepath.Join(root, "Roost", "roost.sqlite")
	if err := os.Mkdir(filepath.Dir(live), 0700); err != nil {
		t.Fatal(err)
	}
	const sentinel = "existing live data sentinel"
	if err := os.WriteFile(live, []byte(sentinel), 0600); err != nil {
		t.Fatal(err)
	}
	url, stop := startTest(t, "")
	setupOwnerTest(t, url)
	stop()
	if _, err := os.Stat(filepath.Join(root, "Roost Preview", "roost-preview.sqlite")); err != nil {
		t.Fatal(err)
	}
	startError(t, live, "live database path")
	if contents, err := os.ReadFile(live); err != nil || string(contents) != sentinel {
		t.Fatalf("live database changed: %v", err)
	}
}
