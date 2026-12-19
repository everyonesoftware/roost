package main

import (
	"fmt"
	"os"
	"testing"

	"roost.local/windows/handoff"
)

func TestInvalidTrayArguments(t *testing.T) {
	for _, args := range [][]string{{"--port", "8080"}, {"https://example.invalid/"}, {"--open", "--open"}} {
		if exit := run(args); exit != 2 {
			t.Errorf("unexpected exit %d for unsupported arguments", exit)
		}
	}
}

// The hosted lifecycle captures stdout in memory, never in evidence. This
// entry point exists only in the scratch test executable, not RoostTray.exe.
func TestInstalledBrowserHandoff(t *testing.T) {
	if os.Getenv("ROOST_TEST_INSTALLED_HANDOFF") != "1" {
		t.Skip("requires the disposable installed Windows service")
	}
	address, err := handoff.BrowserURL()
	if err != nil {
		t.Fatalf("installed service browser handoff failed: %v", err)
	}
	fmt.Println("ROOST_BROWSER_HANDOFF=" + address)
}
