package handoff

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func fixture(t *testing.T) (string, string, *windows.SID) {
	t.Helper()
	owner, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"port":43210}`), 0600); err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf(`\\.\pipe\Roost-test-%d-%d`, os.Getpid(), time.Now().UnixNano()), dir, owner.User.Sid
}

func TestAuthorizedPipeBrowserURL(t *testing.T) {
	name, dir, owner := fixture(t)
	service, err := windows.StringToSid(serviceSID)
	if err != nil {
		t.Fatal(err)
	}
	socket, port := listenerFixture(t)
	broker, err := start(name, dir, service, owner, port, uint32(os.Getpid()), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	get := func() string {
		t.Helper()
		url, err := browserURL(name, func() (uint32, error) { return uint32(os.Getpid()), nil })
		if err != nil {
			t.Fatal(err)
		}
		return url
	}
	home := fmt.Sprintf("http://127.0.0.1:%d/", port)
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"port":65535}`), 0600); err != nil {
		t.Fatal(err)
	}
	if get() != home {
		t.Fatal("wrong URL with no pending setup")
	}
	if err := os.WriteFile(filepath.Join(dir, "pending-owner-setup"), []byte("must-not-return-marker-contents"), 0600); err != nil {
		t.Fatal(err)
	}
	url := get()
	if !strings.HasPrefix(url, home+"#roost-setup=") || len(url) != len(home+"#roost-setup=")+64 {
		t.Fatal("expected loopback URL with a 64-character setup grant")
	}
	if get() != url {
		t.Fatal("a retry did not reuse the grant")
	}
	grant := readGrant(t, dir)
	if grant.Code != strings.TrimPrefix(url, home+"#roost-setup=") || !validCode(grant.Code) ||
		grant.ExpiresAt <= time.Now().UnixMilli() || grant.ExpiresAt > time.Now().Add(grantTTL).UnixMilli() {
		t.Fatal("persisted code or expiry disagrees with the handoff")
	}
	if err := os.Remove(filepath.Join(dir, pendingFile)); err != nil {
		t.Fatal(err)
	}
	if get() != home {
		t.Fatal("post-claim URL contained a fragment")
	}
	if err := socket.Close(); err != nil {
		t.Fatal(err)
	}
	if url, err := browserURL(name, currentPID); err == nil || url != "" {
		t.Fatal("broker returned a URL for a closed listener")
	}
}

func TestClientDoesNotSendBeforeVerifyingPipeServerPID(t *testing.T) {
	name, dir, owner := fixture(t)
	writePending(t, dir)
	_, port := listenerFixture(t)
	broker, err := start(name, dir, owner, owner, port, uint32(os.Getpid()), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	if url, err := browserURL(name, func() (uint32, error) { return uint32(os.Getpid()) + 1, nil }); err == nil || url != "" {
		t.Fatal("a pipe with a different server PID was accepted")
	}
	verified := false
	_, _ = browserURL(name, func() (uint32, error) {
		// Opening the next connection fences the previous use of the pipe.
		verified = true
		assertNoGrant(t, dir)
		return 0, errUnavailable
	})
	if !verified {
		t.Fatal("could not fence the first connection")
	}
}

func TestClientRechecksListenerAfterReceivingReply(t *testing.T) {
	name, dir, owner := fixture(t)
	socket, port := listenerFixture(t)
	broker, err := start(name, dir, owner, owner, port, uint32(os.Getpid()), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	checks := 0
	url, err := browserURL(name, func() (uint32, error) {
		checks++
		if checks == 2 {
			if err := socket.Close(); err != nil {
				t.Fatal(err)
			}
		}
		return currentPID()
	})
	if checks != 2 || err == nil || url != "" {
		t.Fatal("client accepted a reply after the verified listener disappeared")
	}
}

func TestPipeChecksEffectiveSIDEvenWhenACLPermitsConnection(t *testing.T) {
	name, dir, current := fixture(t)
	writePending(t, dir)
	other, err := windows.StringToSid("S-1-5-21-100-200-300-400")
	if err != nil || current.Equals(other) {
		t.Fatal("fixture requires a distinct owner SID")
	}
	_, port := listenerFixture(t)
	broker, err := start(name, dir, current, other, port, uint32(os.Getpid()), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	pipe, err := openClient(name) // Permitted via the service management ACE.
	if err != nil {
		t.Fatal("expected the management ACE to allow connection:", err)
	}
	defer windows.CloseHandle(pipe)
	if n, err := pipeWrite(pipe, 0, []byte{requestByte}); err != nil || n != 1 {
		t.Fatal("request did not arrive at the identity gate:", err)
	}
	if n, err := pipeRead(pipe, 0, make([]byte, replySize)); n != 0 || err == nil {
		t.Fatal("non-owner received a reply")
	}
	assertNoGrant(t, dir)
}

func TestFirstInstanceAndCancelableShutdown(t *testing.T) {
	name, dir, owner := fixture(t)
	broker, err := start(name, dir, owner, owner, 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	if second, err := start(name, dir, owner, owner, 0, 0, nil); err == nil {
		second.Close()
		t.Fatal("a second broker acquired an existing pipe name")
	}
	pipe, err := openClient(name)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(pipe)
	stopped := make(chan struct{})
	go func() { broker.Close(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("broker shutdown waited on an idle client")
	}
	if reopened, err := openClient(name); err == nil {
		windows.CloseHandle(reopened)
		t.Fatal("broker accepted a new connection after shutdown")
	}
}

func TestGrantRotatesAtExpiryAndAcrossBrokerLifetimes(t *testing.T) {
	_, dir, _ := fixture(t)
	writePending(t, dir)
	demand := func(store *grantStore, now time.Time) desktopGrant {
		t.Helper()
		code, err := store.code(now)
		if err != nil || !validCode(code) {
			t.Fatal("did not mint a valid code:", err)
		}
		grant := readGrant(t, dir)
		if grant.Code != code {
			t.Fatal("file and returned code differ")
		}
		return grant
	}
	now := time.Now().Truncate(time.Millisecond)
	store := &grantStore{dir: dir}
	first := demand(store, now)
	if first.ExpiresAt != now.Add(grantTTL).UnixMilli() || demand(store, now.Add(grantTTL-time.Millisecond)) != first {
		t.Fatal("grant was not usable for its full TTL")
	}
	refreshed := demand(store, now.Add(grantTTL))
	if refreshed.Code == first.Code {
		t.Fatal("expired grant was reused")
	}
	if demand(&grantStore{dir: dir}, now.Add(grantTTL+time.Millisecond)).Code == refreshed.Code {
		t.Fatal("new broker reused a previous broker's saved grant")
	}
}

func currentPID() (uint32, error) { return uint32(os.Getpid()), nil }

func listenerFixture(t *testing.T) (*net.TCPListener, uint16) {
	t.Helper()
	socket, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = socket.Close() })
	return socket, uint16(socket.Addr().(*net.TCPAddr).Port)
}

func writePending(t *testing.T, dir string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, pendingFile), []byte("marker-not-a-code"), 0600); err != nil {
		t.Fatal(err)
	}
}

func assertNoGrant(t *testing.T, dir string) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(dir, grantFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("request unexpectedly reached grant publication")
	}
}

func readGrant(t *testing.T, dir string) desktopGrant {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, grantFile))
	var grant desktopGrant
	if err != nil || json.Unmarshal(data, &grant) != nil {
		t.Fatal("could not read back the persisted grant")
	}
	return grant
}
