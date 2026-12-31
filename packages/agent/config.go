package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

const (
	defaultPollIntervalSec = 300
	minPollIntervalSec     = 30
)

type Config struct {
	ServerURL       string `json:"serverUrl"`
	Token           string `json:"token"`
	PollIntervalSec int    `json:"pollIntervalSec,omitempty"`
	RelayListenAddr string `json:"relayListenAddr,omitempty"`
}

func DefaultConfigPath() string {
	if runtime.GOOS == "windows" {
		pd := os.Getenv("ProgramData")
		if pd == "" {
			pd = `C:\ProgramData`
		}
		return filepath.Join(pd, "CyberSMA", "PulseAgent", "config.json")
	}
	return "/etc/cybersma-pulse-agent/config.json"
}

func LoadConfig(path string) (*Config, error) {
	var cfg Config
	data, err := os.ReadFile(path)
	if err != nil {
		// Allow starting purely from environment variables (Docker / container deployments).
		if !errors.Is(err, os.ErrNotExist) || (strings.TrimSpace(os.Getenv("PULSE_URL")) == "" && strings.TrimSpace(os.Getenv("PULSE_TOKEN")) == "") {
			return nil, fmt.Errorf("read config %s: %w", path, err)
		}
	} else {
		// Strip UTF-8 BOM if written by older PowerShell editors.
		if len(data) >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF {
			data = data[3:]
		}
		if err := json.Unmarshal(data, &cfg); err != nil {
			return nil, fmt.Errorf("parse config %s: %w", path, err)
		}
	}

	if v := strings.TrimSpace(os.Getenv("PULSE_URL")); v != "" {
		cfg.ServerURL = v
	}
	if v := strings.TrimSpace(os.Getenv("PULSE_TOKEN")); v != "" {
		cfg.Token = v
	}
	if v := strings.TrimSpace(os.Getenv("PULSE_POLL_INTERVAL_SEC")); v != "" {
		if n, parseErr := strconv.Atoi(v); parseErr == nil && n > 0 {
			cfg.PollIntervalSec = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("PULSE_AGENT_RELAY_ADDR")); v != "" {
		cfg.RelayListenAddr = v
	}

	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	cfg.Token = strings.TrimSpace(cfg.Token)
	cfg.RelayListenAddr = strings.TrimSpace(cfg.RelayListenAddr)
	if cfg.ServerURL == "" {
		return nil, errors.New("config.serverUrl (or PULSE_URL) is required")
	}
	if cfg.Token == "" {
		return nil, errors.New("config.token (or PULSE_TOKEN) is required")
	}
	if cfg.PollIntervalSec <= 0 {
		cfg.PollIntervalSec = defaultPollIntervalSec
	} else if cfg.PollIntervalSec < minPollIntervalSec {
		cfg.PollIntervalSec = minPollIntervalSec
	}
	return &cfg, nil
}
