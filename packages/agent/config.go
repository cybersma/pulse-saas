package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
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
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config %s: %w", path, err)
	}
	// Strip UTF-8 BOM if written by older PowerShell editors.
	if len(data) >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF {
		data = data[3:]
	}
	var cfg Config
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("parse config %s: %w", path, err)
	}
	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	cfg.Token = strings.TrimSpace(cfg.Token)
	if cfg.ServerURL == "" {
		return nil, errors.New("config.serverUrl is required")
	}
	if cfg.Token == "" {
		return nil, errors.New("config.token is required")
	}
	if cfg.PollIntervalSec <= 0 {
		cfg.PollIntervalSec = defaultPollIntervalSec
	} else if cfg.PollIntervalSec < minPollIntervalSec {
		cfg.PollIntervalSec = minPollIntervalSec
	}
	return &cfg, nil
}
