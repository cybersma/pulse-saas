package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

type JsonAssertion struct {
	Path     string `json:"path"`
	Equals   any    `json:"equals,omitempty"`
	Contains string `json:"contains,omitempty"`
}

type SnmpOidRule struct {
	OID       string `json:"oid"`
	Label     string `json:"label,omitempty"`
	Operator  string `json:"operator,omitempty"`
	WarnValue any    `json:"warnValue,omitempty"`
	CritValue any    `json:"critValue,omitempty"`
}

type SnmpJobConfig struct {
	Version        string        `json:"version"`
	Port           int           `json:"port"`
	Preset         string        `json:"preset"`
	Community      string        `json:"community"`
	CpuWarnPct     int           `json:"cpuWarnPct,omitempty"`
	MemWarnPct     int           `json:"memWarnPct,omitempty"`
	DiskWarnPct    int           `json:"diskWarnPct,omitempty"`
	DiskCritPct    int           `json:"diskCritPct,omitempty"`
	BatteryWarnPct int           `json:"batteryWarnPct,omitempty"`
	OIDs           []SnmpOidRule `json:"oids,omitempty"`
}

type MonitorJob struct {
	ID                  string            `json:"id"`
	Name                string            `json:"name"`
	URL                 string            `json:"url"`
	Type                string            `json:"type"`
	Port                int               `json:"port,omitempty"`
	Method              string            `json:"method,omitempty"`
	ExpectedStatus      any               `json:"expectedStatus,omitempty"`
	Keyword             string            `json:"keyword,omitempty"`
	KeywordAbsent       string            `json:"keywordAbsent,omitempty"`
	Headers             map[string]string `json:"headers,omitempty"`
	Body                string            `json:"body,omitempty"`
	ExpectJson          []JsonAssertion   `json:"expectJson,omitempty"`
	FollowRedirects     *bool             `json:"followRedirects,omitempty"`
	VerifyTLS           *bool             `json:"verifyTls,omitempty"`
	TimeoutMs           int               `json:"timeoutMs"`
	DegradedThresholdMs int               `json:"degradedThresholdMs"`
	Retries             int               `json:"retries"`
	SSL                 bool              `json:"ssl,omitempty"`
	SSLWarnDays         int               `json:"sslWarnDays,omitempty"`
	SNMP                *SnmpJobConfig    `json:"snmp,omitempty"`
}

type JobsResponse struct {
	AgentID         string       `json:"agentId"`
	WorkspaceID     string       `json:"workspaceId"`
	PollIntervalSec int          `json:"pollIntervalSec"`
	ServerTime      string       `json:"serverTime"`
	Monitors        []MonitorJob `json:"monitors"`
}

type SslInfo struct {
	ValidTo       string `json:"validTo"`
	DaysRemaining int    `json:"daysRemaining"`
	Issuer        string `json:"issuer,omitempty"`
	Subject       string `json:"subject,omitempty"`
	ExpiringSoon  bool   `json:"expiringSoon"`
}

type ProbeResult struct {
	SiteID       string         `json:"siteId"`
	Status       string         `json:"status"`
	ResponseTime *int64         `json:"responseTime"`
	HTTPStatus   *int           `json:"httpStatus,omitempty"`
	Error        string         `json:"error,omitempty"`
	SSL          *SslInfo       `json:"ssl,omitempty"`
	Metrics      map[string]any `json:"metrics,omitempty"`
	CheckedAt    string         `json:"checkedAt,omitempty"`
}

type ReportRequest struct {
	Hostname string        `json:"hostname,omitempty"`
	OS       string        `json:"os,omitempty"`
	Version  string        `json:"version,omitempty"`
	Results  []ProbeResult `json:"results"`
}

type ReportResponse struct {
	OK              bool         `json:"ok"`
	Accepted        int          `json:"accepted"`
	PollIntervalSec int          `json:"pollIntervalSec"`
	ServerTime      string       `json:"serverTime"`
	Monitors        []MonitorJob `json:"monitors"`
}

type Client struct {
	baseURL    string
	token      string
	hostname   string
	osArch     string
	version    string
	httpClient *http.Client
}

func NewClient(cfg *Config, ver string) *Client {
	host, _ := os.Hostname()
	return &Client{
		baseURL: strings.TrimRight(cfg.ServerURL, "/"),
		token:   cfg.Token,
		hostname: host,
		osArch:  runtime.GOOS + "/" + runtime.GOARCH,
		version: ver,
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
			Transport: &http.Transport{
				TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
			},
		},
	}
}

func (c *Client) applyHeaders(req *http.Request) {
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "CyberSMA-Pulse-Agent/"+c.version)
	if c.hostname != "" {
		req.Header.Set("X-Agent-Hostname", c.hostname)
	}
	req.Header.Set("X-Agent-OS", c.osArch)
	req.Header.Set("X-Agent-Version", c.version)
}

func (c *Client) FetchJobs(ctx context.Context) (*JobsResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/agent/jobs", nil)
	if err != nil {
		return nil, err
	}
	c.applyHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET /api/agent/jobs returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var parsed JobsResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("decode jobs response: %w", err)
	}
	return &parsed, nil
}

func (c *Client) SubmitReport(ctx context.Context, results []ProbeResult) (*ReportResponse, error) {
	payload := ReportRequest{
		Hostname: c.hostname,
		OS:       c.osArch,
		Version:  c.version,
		Results:  results,
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/api/agent/report", bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	c.applyHeaders(req)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("POST /api/agent/report returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var parsed ReportResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("decode report response: %w", err)
	}
	return &parsed, nil
}
