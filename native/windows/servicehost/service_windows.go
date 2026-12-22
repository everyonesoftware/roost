package main

import (
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"roost.local/windows/handoff"
)

type failure struct {
	code    windows.Errno
	message string
}

type limits struct {
	startup, shutdown, checkpoint time.Duration
}

// Leave time for an active HomeKit request (bounded at 15 seconds) to persist its acknowledgement.
var defaultLimits = limits{30 * time.Second, 22 * time.Second, time.Second}

type serviceHost struct {
	root    string
	options options
	limits  limits
}

func (h serviceHost) Execute(_ []string, requests <-chan svc.ChangeRequest, statuses chan<- svc.Status) (bool, uint32) {
	f := h.run(requests, nil, func(status svc.Status) { statuses <- status })
	if f != nil {
		// SCM writes the nonzero Win32 exit code to the System event log. Never
		// send it child output, arguments, paths, or arbitrary error strings.
		return false, uint32(f.code)
	}
	return false, 0
}

func (h serviceHost) run(requests <-chan svc.ChangeRequest, stop <-chan struct{}, report func(svc.Status)) *failure {
	var status svc.Status
	pending := func(state svc.State) {
		status = svc.Status{State: state, CheckPoint: 1, WaitHint: uint32((3 * h.limits.checkpoint).Milliseconds())}
		report(status)
	}
	pending(svc.StartPending)
	if h.options.failure != nil {
		return h.options.failure
	}
	protectDesktop := !h.options.console && h.options.desktopOwnerSID != ""
	if protectDesktop && h.options.name != "Roost" {
		return &failure{windows.ERROR_INVALID_PARAMETER, "browser handoff requires the Roost service name"}
	}

	deadline := time.NewTimer(h.limits.startup)
	defer deadline.Stop()
	ticks := time.NewTicker(h.limits.checkpoint)
	defer ticks.Stop()

	type launchResult struct {
		proc *child
		fail *failure
	}
	launch := make(chan launchResult)
	abandon := make(chan struct{})
	defer close(abandon)
	go func() {
		proc, fail := launchChild(h.root, h.options.dataDir)
		select {
		case launch <- launchResult{proc, fail}:
		case <-abandon:
			if proc != nil {
				proc.close()
			}
		}
	}()

	var proc *child
	defer func() {
		if proc != nil {
			proc.close()
		}
	}()
	var ready <-chan bool
	var done <-chan struct{}
	var result *failure
	var broker *handoff.Broker
	var brokerDone <-chan struct{}
	closeBroker := func() {
		if broker != nil {
			broker.Close()
			broker, brokerDone = nil, nil
		}
	}
	defer closeBroker()
	beginStop := func(cause *failure) {
		result = cause
		pending(svc.StopPending)
		closeBroker()
		deadline.Reset(h.limits.shutdown)
		ready = nil
		stop = nil
		if proc != nil {
			_ = proc.stdin.Close()
		}
	}

	for {
		select {
		case r := <-launch:
			launch = nil
			if r.fail != nil {
				if status.State == svc.StopPending {
					return result
				}
				return r.fail
			}
			proc, done = r.proc, r.proc.done
			if status.State == svc.StopPending {
				_ = proc.stdin.Close()
			} else {
				ready = proc.ready
			}
		case request, ok := <-requests:
			if !ok {
				requests = nil
				if status.State != svc.StopPending {
					beginStop(nil)
				}
				continue
			}
			switch request.Cmd {
			case svc.Interrogate:
				report(status)
			case svc.Stop, svc.Shutdown:
				if status.State != svc.StopPending {
					beginStop(nil)
				}
			}
		case <-stop:
			beginStop(nil)
		case valid := <-ready:
			ready = nil
			if !valid {
				beginStop(&failure{windows.ERROR_INVALID_DATA, "backend did not send the expected readiness line"})
				continue
			}
			select {
			case <-done:
				return earlyExit
			default:
			}
			if protectDesktop {
				var err error
				broker, err = handoff.Start(h.options.dataDir, h.options.desktopOwnerSID, proc.pid, done)
				if err != nil {
					beginStop(launchFailure(windows.ERROR_GEN_FAILURE, "could not start the local browser handoff", err))
					continue
				}
				brokerDone = broker.Done()
			}
			deadline.Stop()
			status = svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
			report(status)
		case <-brokerDone:
			beginStop(&failure{windows.ERROR_GEN_FAILURE, "local browser handoff stopped unexpectedly"})
		case <-done:
			switch status.State {
			case svc.StartPending:
				return earlyExit
			case svc.StopPending:
				if result != nil {
					return result
				}
				if proc.clean {
					return nil
				}
				return &failure{windows.ERROR_PROCESS_ABORTED, "backend exited with an error during shutdown"}
			default:
				return &failure{windows.ERROR_PROCESS_ABORTED, "backend exited unexpectedly"}
			}
		case <-deadline.C:
			if status.State == svc.StartPending {
				beginStop(&failure{windows.ERROR_SERVICE_REQUEST_TIMEOUT, "backend startup timed out"})
			} else if status.State == svc.StopPending {
				if result != nil {
					return result
				}
				return &failure{windows.ERROR_TIMEOUT, "backend did not stop before the shutdown deadline"}
			}
		case <-ticks.C:
			if status.State == svc.StartPending || status.State == svc.StopPending {
				status.CheckPoint++
				report(status)
			}
		}
	}
}

var earlyExit = &failure{windows.ERROR_APP_INIT_FAILURE, "backend exited before readiness"}
