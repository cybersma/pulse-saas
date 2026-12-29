//go:build windows

package main

import (
	"context"
	"log"

	"golang.org/x/sys/windows/svc"
)

const windowsServiceName = "CyberSMAPulseAgent"

type pulseService struct {
	run func(ctx context.Context)
}

func (s *pulseService) Execute(_ []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	const accepted = svc.AcceptStop | svc.AcceptShutdown
	status <- svc.Status{State: svc.StartPending}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.run(ctx)
	}()

	status <- svc.Status{State: svc.Running, Accepts: accepted}

	for {
		select {
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				cancel()
				<-done
				return false, 0
			default:
			}
		case <-done:
			return false, 0
		}
	}
}

func runServiceOrConsole(run func(ctx context.Context)) error {
	isSvc, err := svc.IsWindowsService()
	if err != nil {
		log.Printf("detect windows service failed (%v); running in console mode", err)
	}
	if isSvc {
		return svc.Run(windowsServiceName, &pulseService{run: run})
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	run(ctx)
	return nil
}
