package handoff

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

const (
	pendingFile = "pending-owner-setup"
	grantFile   = "desktop-owner-grant.json"
	codeLength  = 64
	grantTTL    = 5 * time.Minute
)

type desktopGrant struct {
	Code      string `json:"code"`
	ExpiresAt int64  `json:"expiresAt"`
}

// Only the pipe loop accesses this store. Never load a grant from an earlier
// broker lifetime; the worker also removes the old file before serving HTTP.
type grantStore struct {
	dir     string
	current desktopGrant
}

func (s *grantStore) pending() (bool, error) {
	info, err := os.Lstat(filepath.Join(s.dir, pendingFile))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return false, errUnavailable
	}
	return true, nil
}

func (s *grantStore) code(now time.Time) (string, error) {
	pending, err := s.pending()
	if err != nil || !pending {
		s.current = desktopGrant{}
		return "", err
	}
	if s.current.ExpiresAt > now.UnixMilli() {
		return s.current.Code, nil
	}
	var entropy [codeLength / 2]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		return "", errUnavailable
	}
	newGrant := desktopGrant{hex.EncodeToString(entropy[:]), now.Add(grantTTL).UnixMilli()}
	if err := s.publish(newGrant); err != nil {
		return "", errUnavailable
	}
	// The backend may have claimed the owner while we were publishing. Do
	// not return a code if its marker is no longer there.
	pending, err = s.pending()
	if err != nil || !pending {
		s.current = desktopGrant{}
		if !pending && err == nil {
			_ = os.Remove(filepath.Join(s.dir, grantFile))
		}
		return "", err
	}
	s.current = newGrant
	return newGrant.Code, nil
}

func (s *grantStore) publish(grant desktopGrant) error {
	// On Windows the private directory's inherited DACL (verified by the
	// worker) is the protection, not the mode bits. Stage on the same volume.
	temp, err := os.CreateTemp(s.dir, ".desktop-owner-grant-*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if err := json.NewEncoder(temp).Encode(grant); err != nil {
		_ = temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return windows.MoveFileEx(windows.StringToUTF16Ptr(temp.Name()),
		windows.StringToUTF16Ptr(filepath.Join(s.dir, grantFile)),
		windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}

func validCode(code string) bool {
	if len(code) != codeLength {
		return false
	}
	for i := range len(code) {
		if c := code[i]; !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
