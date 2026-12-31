package main

import (
	"regexp"
	"slices"
)

type setupStep struct{ id, label string }

var commonSteps = []setupStep{
	{"check", "Check the installer"},
	{"extract", "Extract files"},
	{"prepare", "Check this computer"},
}

var finishStep = setupStep{"finish", "Finish setup"}

// Step ids match the ROOST_SETUP_STAGE names written by service-install.ps1.
var modeSteps = map[string][]setupStep{
	"install": {
		{"install", "Copy Roost files"},
		{"register", "Register the Windows service"},
		{"start", "Start the service"},
		{"tray", "Set up the tray icon"},
	},
	"update": {
		{"confirm", "Confirm the update"},
		{"update", "Copy the new version"},
		{"stop", "Stop the service"},
		{"backup", "Back up household data"},
		{"apply", "Switch versions and start Roost"},
	},
	"uninstall": {
		{"uninstall", "Remove the tray icon"},
		{"service", "Remove the service"},
		{"files", "Remove program files"},
	},
}

var modeHeadings = map[string]string{
	"":          "Preparing Roost",
	"install":   "Installing Roost",
	"update":    "Updating Roost",
	"uninstall": "Uninstalling Roost",
}

const (
	markPending = "○  "
	markActive  = "●  "
	markDone    = "✓  "
	markFailed  = "✕  "
)

// setupModel tracks which step Setup has reached. It only ever reports stages
// that the installer announced.
type setupModel struct {
	mode, current string
	// interrupted is the step that was running when a rollback started.
	interrupted string
}

func newSetupModel(uninstall bool) setupModel {
	m := setupModel{current: "check"}
	if uninstall {
		m.mode = "uninstall"
	}
	return m
}

func (m *setupModel) steps() []setupStep {
	steps := slices.Concat(commonSteps, modeSteps[m.mode], []setupStep{finishStep})
	if m.interrupted != "" {
		at := slices.IndexFunc(steps, func(s setupStep) bool { return s.id == m.interrupted })
		steps = append(steps[:at+1], setupStep{"rollback", "Restore the previous version"})
	}
	return steps
}

// stage moves to a named step and reports whether the name was recognized.
func (m *setupModel) stage(id string) bool {
	if id == "rollback" {
		if m.interrupted == "" {
			m.interrupted = m.current
		}
		m.current = id
		return true
	}
	mode := m.mode
	for name, steps := range modeSteps {
		if slices.ContainsFunc(steps, func(s setupStep) bool { return s.id == id }) {
			mode = name
		}
	}
	known := slices.Concat(commonSteps, modeSteps[mode], []setupStep{finishStep})
	if !slices.ContainsFunc(known, func(s setupStep) bool { return s.id == id }) {
		return false
	}
	m.mode, m.current = mode, id
	return true
}

func (m *setupModel) heading() string {
	if m.current == "rollback" {
		return "Restoring the previous version"
	}
	return modeHeadings[m.mode]
}

// rows renders the checklist and returns the index of the current step.
func (m *setupModel) rows(failed, complete bool) ([]string, int) {
	steps := m.steps()
	current := slices.IndexFunc(steps, func(s setupStep) bool { return s.id == m.current })
	rows := make([]string, len(steps))
	for i, step := range steps {
		mark := markPending
		switch {
		case complete || i < current:
			mark = markDone
		case i == current && failed:
			mark = markFailed
		case i == current:
			mark = markActive
		}
		if step.id == m.interrupted {
			mark = markFailed
		}
		rows[i] = mark + step.label
	}
	return rows, current
}

type setupQuestion struct {
	heading, detail, accept, decline string
	acceptDefault                    bool
	// The words the installer expects for each button.
	acceptAnswer, declineAnswer string
}

var updateQuestion = regexp.MustCompile(
	`\Aupdate:([0-9]{1,9}(?:\.[0-9]{1,9}){1,3}):([0-9]{1,9}(?:\.[0-9]{1,9}){1,3})\z`)

// parseQuestion accepts only the fixed questions the installer can ask.
func parseQuestion(text string) (setupQuestion, bool) {
	if v := updateQuestion.FindStringSubmatch(text); v != nil {
		return setupQuestion{
			heading: "Update Roost " + v[1] + " to " + v[2] + "?",
			detail: "The service will restart briefly. " +
				"Your household data and settings will be kept.",
			accept: "Update", decline: "Cancel",
			acceptAnswer: "yes", declineAnswer: "no",
		}, true
	}
	var heading string
	switch text {
	case "finish:installed":
		heading = "Roost is installed"
	case "finish:updated":
		heading = "Roost is updated"
	default:
		return setupQuestion{}, false
	}
	return setupQuestion{
		heading: heading,
		detail:  "Open the dashboard now, or use the Roost tray icon later.",
		accept:  "Open Roost", decline: "Close",
		acceptAnswer: "open", declineAnswer: "close",
	}, true
}
