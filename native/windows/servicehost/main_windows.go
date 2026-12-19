package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"unicode/utf16"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

const readyLine = "ROOST_READY\n"

type options struct {
	name, dataDir, desktopOwnerSID string
	console                        bool
	failure                        *failure
}

func parseOptions(args []string) options {
	var o options
	flags := flag.NewFlagSet("RoostService", flag.ContinueOnError)
	flags.SetOutput(io.Discard) // Flag errors can contain raw arguments.
	flags.StringVar(&o.name, "name", "Roost", "SCM service name")
	flags.StringVar(&o.dataDir, "data-dir", "", "absolute service data directory")
	flags.StringVar(&o.desktopOwnerSID, "desktop-owner-sid", "", "Windows account permitted to open owner setup")
	flags.BoolVar(&o.console, "console", false, "run without SCM; stop on interrupt or stdin EOF")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 {
		o.failure = &failure{windows.ERROR_INVALID_PARAMETER, "invalid service arguments"}
	} else if !filepath.IsAbs(o.dataDir) || strings.ContainsRune(o.dataDir, 0) {
		o.failure = &failure{windows.ERROR_INVALID_PARAMETER, "--data-dir must be an absolute path"}
	} else if !o.console || o.desktopOwnerSID != "" {
		sid, err := windows.StringToSid(o.desktopOwnerSID)
		if err != nil || sid.String() != o.desktopOwnerSID ||
			(!strings.HasPrefix(o.desktopOwnerSID, "S-1-5-21-") && !strings.HasPrefix(o.desktopOwnerSID, "S-1-12-1-")) {
			o.failure = &failure{windows.ERROR_INVALID_PARAMETER, "invalid desktop owner account SID"}
		}
	}
	return o
}

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
	o := parseOptions(args)
	if o.name == "" || len(utf16.Encode([]rune(o.name))) > 256 || strings.ContainsAny(o.name, "\\/\x00") {
		fmt.Fprintln(os.Stderr, "RoostService: invalid service name")
		return 1
	}
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, "RoostService: cannot resolve the installed executable")
		return 1
	}
	h := serviceHost{root: filepath.Dir(exe), options: o, limits: defaultLimits}
	if o.console {
		return runConsole(h)
	}
	if err := svc.Run(o.name, h); err != nil {
		fmt.Fprintln(os.Stderr, "RoostService: could not connect to SCM (use --console to run interactively)")
		return 1
	}
	return 0
}

func runConsole(h serviceHost) int {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		cancel()
	}()
	failure := h.run(nil, ctx.Done(), func(status svc.Status) {
		if status.State == svc.Running {
			fmt.Fprint(os.Stdout, readyLine)
		}
	})
	if failure != nil {
		fmt.Fprintln(os.Stderr, "RoostService: "+failure.message)
		return 1
	}
	return 0
}
