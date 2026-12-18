package main

import (
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/signal"

	"roost.local/windows/server"
	"roost.local/windows/tray"
)

//go:embed assets/accounts.html assets/accounts.css assets/accounts.js
var assets embed.FS

func main() {
	// Velopack runs these hooks with the package version as a second argument.
	// They need no app work and must not open the tray, browser, or database.
	if len(os.Args) == 3 {
		switch os.Args[1] {
		case "--veloapp-install", "--veloapp-uninstall", "--veloapp-updated", "--veloapp-obsolete":
			return
		}
	}
	flags := flag.NewFlagSet("Roost", flag.ContinueOnError)
	port := flags.Int("port", 0, "loopback port (0 chooses a free port)")
	database := flags.String("db", "", "preview SQLite path")
	headless := flags.Bool("headless", false, "run without the notification icon")
	stopOnEOF := flags.Bool("exit-on-stdin-close", false, "headless test mode: read a 32-byte setup seed from stdin and exit on EOF")
	if err := flags.Parse(os.Args[1:]); err != nil {
		if !errors.Is(err, flag.ErrHelp) {
			startupError(err, *headless)
			os.Exit(2)
		}
		return
	}
	if flags.NArg() != 0 || *port < 0 || *port > 65535 || (*stopOnEOF && !*headless) {
		startupError(errors.New("invalid arguments; --port must be 0–65535 and --exit-on-stdin-close requires --headless"), *headless)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx, *port, *database, *headless, *stopOnEOF); err != nil {
		startupError(err, *headless)
		os.Exit(1)
	}
}

func run(ctx context.Context, port int, database string, headless, stopOnEOF bool) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var seed [32]byte
	if stopOnEOF {
		if _, err := io.ReadFull(os.Stdin, seed[:]); err != nil {
			return fmt.Errorf("read headless setup seed: %w", err)
		}
	} else {
		rand.Read(seed[:])
	}
	setupToken := hex.EncodeToString(seed[:])
	web, err := fs.Sub(assets, "assets")
	if err != nil {
		return err
	}
	url, done, err := server.Start(ctx, port, database, web, setupToken)
	if err != nil {
		return err
	}
	fmt.Printf("Roost listening at %s\n", url)
	if stopOnEOF {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			cancel()
		}()
	}
	if headless {
		return <-done
	}
	serverResult := make(chan error, 1)
	go func() {
		serverResult <- <-done
		cancel()
	}()
	trayErr := tray.Run(ctx, url+"/#roost-setup="+setupToken, cancel)
	cancel()
	return errors.Join(trayErr, <-serverResult)
}

func startupError(err error, headless bool) {
	fmt.Fprintln(os.Stderr, err)
	if !headless {
		tray.ReportError(err.Error())
	}
}
