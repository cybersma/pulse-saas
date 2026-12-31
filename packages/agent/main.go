package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"time"
)

var version = "dev"

func runCycle(ctx context.Context, client *Client, knownJobs []MonitorJob) ([]MonitorJob, int) {
	jobs := knownJobs
	pollSec := 0

	fetched, err := client.FetchJobs(ctx)
	if err != nil {
		log.Printf("warn: fetch jobs failed: %v", err)
		if len(jobs) == 0 {
			return jobs, pollSec
		}
	} else {
		jobs = fetched.Monitors
		pollSec = fetched.PollIntervalSec
	}

	results := ProbeAll(ctx, jobs)
	resp, err := client.SubmitReport(ctx, results)
	if err != nil {
		log.Printf("warn: submit report failed: %v", err)
		return jobs, pollSec
	}
	if resp.PollIntervalSec >= minPollIntervalSec {
		pollSec = resp.PollIntervalSec
	}
	if resp.Monitors != nil {
		jobs = resp.Monitors
	}
	log.Printf("ok: reported %d monitor result(s), next poll in %ds", resp.Accepted, pollSec)
	return jobs, pollSec
}

func main() {
	configPath := flag.String("config", DefaultConfigPath(), "Path to agent config.json")
	runOnce := flag.Bool("run-once", false, "Run a single probe & report cycle and exit")
	showVersion := flag.Bool("version", false, "Print agent version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("pulse-agent %s\n", version)
		return
	}

	cfg, err := LoadConfig(*configPath)
	if err != nil {
		log.Fatalf("config error: %v", err)
	}

	client := NewClient(cfg, version)
	if *runOnce {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		runCycle(ctx, client, nil)
		return
	}

	err = runServiceOrConsole(func(ctx context.Context) {
		interval := time.Duration(cfg.PollIntervalSec) * time.Second
		log.Printf("starting CyberSMA Pulse Local Agent %s -> %s (every %s)", version, cfg.ServerURL, interval)

		if cfg.RelayListenAddr != "" {
			go func() {
				if relayErr := StartHeartbeatRelay(ctx, cfg.RelayListenAddr, cfg.ServerURL, client.httpClient); relayErr != nil {
					log.Printf("warn: heartbeat relay stopped: %v", relayErr)
				}
			}()
		}

		var knownJobs []MonitorJob
		var nextSec int
		knownJobs, nextSec = runCycle(ctx, client, knownJobs)
		if nextSec >= minPollIntervalSec {
			interval = time.Duration(nextSec) * time.Second
		}

		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				log.Printf("shutting down CyberSMA Pulse Local Agent")
				return
			case <-ticker.C:
				knownJobs, nextSec = runCycle(ctx, client, knownJobs)
				if nextSec >= minPollIntervalSec && time.Duration(nextSec)*time.Second != interval {
					interval = time.Duration(nextSec) * time.Second
					ticker.Reset(interval)
				}
			}
		}
	})
	if err != nil {
		log.Printf("fatal: %v", err)
		os.Exit(1)
	}
}
