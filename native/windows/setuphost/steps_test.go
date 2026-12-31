package main

import (
	"slices"
	"strings"
	"testing"
)

func TestSetupChecklistFollowsInstallerStages(t *testing.T) {
	m := newSetupModel(false)
	if rows, _ := m.rows(false, false); len(rows) != 4 || m.heading() != "Preparing Roost" {
		t.Fatalf("unexpected initial checklist: %q", rows)
	}
	for _, stage := range []string{"extract", "prepare", "update", "stop", "backup"} {
		if !m.stage(stage) {
			t.Fatalf("stage %q was not recognized", stage)
		}
	}
	if m.stage("TEST_PRIVATE_VALUE") || m.current != "backup" {
		t.Fatal("an unknown stage changed the checklist")
	}
	rows, current := m.rows(false, false)
	if m.heading() != "Updating Roost" || rows[current] != markActive+"Back up household data" ||
		rows[current-1] != markDone+"Stop the service" || !strings.HasPrefix(rows[current+1], markPending) {
		t.Fatalf("unexpected update checklist: %q", rows)
	}
	m.stage("rollback")
	rows, current = m.rows(false, false)
	want := []string{markFailed + "Back up household data", markActive + "Restore the previous version"}
	if !slices.Equal(rows[current-1:], want) {
		t.Fatalf("unexpected rollback checklist: %q", rows)
	}
	for _, stage := range []string{"check", "install", "register", "start", "tray", "finish"} {
		install := newSetupModel(false)
		if !install.stage(stage) {
			t.Errorf("install stage %q was not recognized", stage)
		}
	}
	uninstall := newSetupModel(true)
	for _, stage := range []string{"uninstall", "service", "files", "finish"} {
		if !uninstall.stage(stage) || uninstall.heading() != "Uninstalling Roost" {
			t.Errorf("uninstall stage %q was not recognized", stage)
		}
	}
}

func TestSetupQuestionsAreFixed(t *testing.T) {
	q, ok := parseQuestion("update:0.1.41:0.1.42")
	if !ok || q.heading != "Update Roost 0.1.41 to 0.1.42?" || q.acceptDefault {
		t.Fatalf("unexpected update question: %+v", q)
	}
	if q, ok = parseQuestion("finish:updated"); !ok || q.acceptAnswer != "open" || q.acceptDefault {
		t.Fatalf("unexpected finish question: %+v", q)
	}
	for _, bad := range []string{"", "finish:", "update:1:2", "update:0.1.41:evil text"} {
		if _, ok := parseQuestion(bad); ok {
			t.Errorf("accepted question %q", bad)
		}
	}
}
