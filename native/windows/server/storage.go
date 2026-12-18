package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	_ "modernc.org/sqlite"
)

const (
	previewApplicationID = 1380995670 // RPRV; never shared with the Node/legacy database.
	previewSchemaVersion = 1
)

// Based on the historic Go schema; the format has its own application ID and
// version. Do not adopt old schemas just because some of their tables match.
var previewSchema = map[string]string{
	"records": `CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID`,
	"users": `CREATE TABLE users (
 id INTEGER PRIMARY KEY,
 username TEXT NOT NULL UNIQUE,
 role TEXT NOT NULL CHECK(role IN ('owner','member')),
 password_salt BLOB NOT NULL CHECK(length(password_salt)=16),
 password_hash BLOB NOT NULL CHECK(length(password_hash)=32),
 created_at INTEGER NOT NULL
)`,
	"users_one_owner": `CREATE UNIQUE INDEX users_one_owner ON users(role) WHERE role='owner'`,
	"sessions": `CREATE TABLE sessions (
 token_digest BLOB NOT NULL PRIMARY KEY CHECK(length(token_digest)=32),
 user_id INTEGER NOT NULL REFERENCES users(id),
 expires_at INTEGER NOT NULL
) WITHOUT ROWID`,
	"sessions_expiry": `CREATE INDEX sessions_expiry ON sessions(expires_at)`,
	"sessions_user":   `CREATE INDEX sessions_user ON sessions(user_id)`,
}

var incompatibleDatabase = errors.New("incompatible database: use a new Roost Preview database; no live or legacy database is opened or imported")
var sqliteSidecars = [...]string{"-journal", "-wal", "-shm"}

func databasePath(path string) (string, error) {
	config, configErr := os.UserConfigDir()
	if path == "" {
		if configErr != nil {
			return "", fmt.Errorf("locate Roost Preview user configuration: %w", configErr)
		}
		if err := os.MkdirAll(config, 0700); err != nil {
			return "", fmt.Errorf("create user configuration directory: %w", err)
		}
		path = filepath.Join(config, "Roost Preview", "roost-preview.sqlite")
	}
	if path == ":memory:" || strings.HasPrefix(strings.ToLower(path), "file:") || strings.ContainsAny(path, "?\x00") || strings.HasSuffix(path, "/") || filepath.Base(path) == "." || filepath.Base(path) == ".." || (runtime.GOOS == "windows" && strings.HasSuffix(path, `\`)) {
		return "", errors.New("database path must identify an unambiguous filesystem file")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if configErr == nil && strings.EqualFold(abs, filepath.Join(config, "Roost", "roost.sqlite")) {
		return "", errors.New("live database path is not allowed in Roost Preview")
	}
	if dir := filepath.Dir(abs); dir == abs || filepath.Dir(dir) == dir {
		return "", errors.New("database path must be inside a private child directory")
	}
	if err := validateStoragePath(abs); err != nil {
		return "", err
	}
	return abs, nil
}

// Adapt the historic Windows/Linux path and permission checks. Only the final
// directory is created; an explicit path's parent is trusted by the caller.
func prepareDatabase(path string) (bool, error) {
	dir := filepath.Dir(path)
	if err := privateDirectory(dir); err != nil {
		return false, fmt.Errorf("database directory must be private (%s): %w", dir, err)
	}
	fresh := false
	for _, name := range []string{path, path + "-journal", path + "-wal", path + "-shm"} {
		info, err := os.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			if name == path {
				fresh = true
			}
			continue
		}
		if err != nil {
			return false, err
		}
		if !info.Mode().IsRegular() {
			return false, fmt.Errorf("database files must be regular files: %s", name)
		}
		if err = privateFile(name, info); err != nil {
			return false, fmt.Errorf("database file must be private (%s): %w", name, err)
		}
		if fresh {
			return false, incompatibleDatabase
		}
	}
	if fresh {
		return true, nil
	}
	// Read just the file header before letting SQLite open any existing file.
	// Normal Node and historic Go SQLite databases never have this marker.
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	var header [100]byte
	if _, err = io.ReadFull(f, header[:]); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return false, incompatibleDatabase
		}
		return false, err
	}
	// The preview only writes the rollback-journal format (both versions 1).
	if !bytes.Equal(header[:16], []byte("SQLite format 3\x00")) || header[18] != 1 || header[19] != 1 || binary.BigEndian.Uint32(header[60:64]) != previewSchemaVersion || binary.BigEndian.Uint32(header[68:72]) != previewApplicationID {
		return false, incompatibleDatabase
	}
	return false, nil
}

func openDatabase(ctx context.Context, path string) (*sql.DB, error) {
	path, err := databasePath(path)
	if err != nil {
		return nil, err
	}
	fresh, err := prepareDatabase(path)
	if err != nil {
		return nil, err
	}
	if fresh {
		if err := createDatabase(ctx, path); err != nil {
			return nil, err
		}
		// Apply the existing-file gates to the published name as well (notably
		// Windows long-name and link checks) before letting SQLite open it.
		missing, err := prepareDatabase(path)
		if err != nil {
			return nil, err
		}
		if missing {
			return nil, fmt.Errorf("published database not found: %w", os.ErrNotExist)
		}
	}
	// Neither a WAL checkpoint nor rollback-journal recovery may happen as a
	// side effect of inspecting a database we might reject. Untouched sidecars
	// remain available for offline recovery; never open this candidate writable.
	if err := requireNoSidecars(path); err != nil {
		return nil, err
	}
	inspection, err := connectDatabase(path, true)
	if err != nil {
		return nil, err
	}
	if err := errors.Join(checkSchema(ctx, inspection), inspection.Close()); err != nil {
		return nil, err
	}
	if err := requireNoSidecars(path); err != nil {
		return nil, err
	}
	db, err := connectDatabase(path, false)
	if err != nil {
		return nil, err
	}
	if err := db.PingContext(ctx); err != nil {
		return nil, errors.Join(err, db.Close())
	}
	return db, nil
}

func connectDatabase(path string, inspectOnly bool) (*sql.DB, error) {
	filename := filepath.ToSlash(path)
	if runtime.GOOS == "windows" {
		filename = "/" + filename
	}
	uri := url.URL{Scheme: "file", Path: filename}
	params := url.Values{"mode": {"rw"}, "_pragma": {"busy_timeout(3000)", "trusted_schema(OFF)", "foreign_keys(ON)", "secure_delete(ON)"}}
	if inspectOnly {
		params.Set("mode", "ro")
		params.Set("immutable", "1") // No locking, journal recovery, or sidecar updates.
		params["_pragma"] = []string{"trusted_schema(OFF)"}
	}
	uri.RawQuery = params.Encode()
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

func requireNoSidecars(path string) error {
	for _, suffix := range sqliteSidecars {
		if _, err := os.Lstat(path + suffix); err == nil {
			return fmt.Errorf("unexpected SQLite sidecar %s: %w", path+suffix, incompatibleDatabase)
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func reserveStagedDatabase(path string) (string, error) {
	// Reserve a unique name in the already-validated private directory. An
	// abandoned candidate is never reused or removed by a different attempt.
	const prefix = ".roost-init-"
	pattern := prefix + "*.sqlite"
	if strings.HasPrefix(strings.ToLower(filepath.Base(path)), prefix) {
		pattern = ".roost-stage-*.sqlite"
	}
	for {
		f, err := os.CreateTemp(filepath.Dir(path), pattern)
		if err != nil {
			return "", err
		}
		staged := f.Name()
		if err := f.Close(); err != nil {
			return "", errors.Join(err, os.Remove(staged))
		}
		if err := requireNoSidecars(staged); err != nil {
			if cleanupErr := os.Remove(staged); cleanupErr != nil || !errors.Is(err, incompatibleDatabase) {
				return "", errors.Join(err, cleanupErr)
			}
			// Even an orphaned sidecar for this random name is not ours.
			continue
		}
		return staged, nil
	}
}

func createDatabase(ctx context.Context, path string) error {
	staged, err := reserveStagedDatabase(path)
	if err != nil {
		return err
	}
	published := false
	defer func() {
		if !published {
			for _, suffix := range sqliteSidecars {
				_ = os.Remove(staged + suffix)
			}
			_ = os.Remove(staged)
		}
	}()
	info, err := os.Lstat(staged)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("staged database must be a regular file")
	}
	if err := privateFile(staged, info); err != nil {
		return fmt.Errorf("staged database must be private: %w", err)
	}
	db, err := connectDatabase(staged, false)
	if err != nil {
		return err
	}
	if err := errors.Join(initializeDatabase(ctx, db), db.Close()); err != nil {
		return err
	}
	if err := requireNoSidecars(staged); err != nil {
		return err
	}
	f, err := os.OpenFile(staged, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	if err := requireNoSidecars(path); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := publishDatabase(staged, path); err != nil {
		return fmt.Errorf("publish initialized database: %w", err)
	}
	published = true
	return nil
}

func initializeDatabase(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, name := range []string{"records", "users", "users_one_owner", "sessions", "sessions_expiry", "sessions_user"} {
		if _, err = tx.ExecContext(ctx, previewSchema[name]); err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, fmt.Sprintf("PRAGMA application_id=%d; PRAGMA user_version=%d", previewApplicationID, previewSchemaVersion)); err != nil {
		return err
	}
	return tx.Commit()
}

func checkSchema(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, `SELECT name,sql FROM sqlite_schema`)
	if err != nil {
		return err
	}
	defer rows.Close()
	seen := 0
	autoIndex := false
	for rows.Next() {
		var name string
		var ddl sql.NullString
		if err := rows.Scan(&name, &ddl); err != nil {
			return err
		}
		if name == "sqlite_autoindex_users_1" && !ddl.Valid {
			autoIndex = true
			continue
		}
		expected, ok := previewSchema[name]
		if !ok || !ddl.Valid || expected != ddl.String {
			return incompatibleDatabase
		}
		seen++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if seen != len(previewSchema) || !autoIndex {
		return incompatibleDatabase
	}
	return nil
}
