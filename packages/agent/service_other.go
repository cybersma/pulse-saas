//go:build !windows

package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"
)

func runServiceOrConsole(run func(ctx context.Context)) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	run(ctx)
	return nil
}
