package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxProbeConcurrency = 5
	maxBodyBytes        = 2 << 20 // 2 MB
	defaultTimeoutMs    = 10000
	defaultDegradedMs   = 2000
	defaultSSLWarnDays  = 30
)

var pingRTTRegex = regexp.MustCompile(`(?i)time[=<]\s*([0-9]+(?:\.[0-9]+)?)\s*ms`)

func int64Ptr(v int64) *int64 { return &v }
func intPtr(v int) *int       { return &v }

func effectiveTimeout(job MonitorJob) time.Duration {
	ms := job.TimeoutMs
	if ms <= 0 {
		ms = defaultTimeoutMs
	}
	if ms > 30000 {
		ms = 30000
	}
	return time.Duration(ms) * time.Millisecond
}

func effectiveDegradedMs(job MonitorJob) int64 {
	if job.DegradedThresholdMs > 0 {
		return int64(job.DegradedThresholdMs)
	}
	return defaultDegradedMs
}

func effectiveRetries(job MonitorJob) int {
	if job.Retries < 0 {
		return 0
	}
	if job.Retries > 2 {
		return 2
	}
	return job.Retries
}

func effectiveSSLWarnDays(job MonitorJob) int {
	if job.SSLWarnDays > 0 {
		return job.SSLWarnDays
	}
	return defaultSSLWarnDays
}

func ProbeAll(ctx context.Context, jobs []MonitorJob) []ProbeResult {
	if len(jobs) == 0 {
		return []ProbeResult{}
	}
	results := make([]ProbeResult, len(jobs))
	sem := make(chan struct{}, maxProbeConcurrency)
	var wg sync.WaitGroup

	for i, job := range jobs {
		wg.Add(1)
		go func(idx int, j MonitorJob) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				results[idx] = ProbeResult{
					SiteID:    j.ID,
					Status:    "down",
					Error:     "probe cancelled",
					CheckedAt: time.Now().UTC().Format(time.RFC3339),
				}
				return
			}
			results[idx] = ProbeOne(ctx, j)
		}(i, job)
	}
	wg.Wait()
	return results
}

func ProbeOne(ctx context.Context, job MonitorJob) ProbeResult {
	attempts := 1 + effectiveRetries(job)
	var last ProbeResult
	for i := 0; i < attempts; i++ {
		switch strings.ToLower(job.Type) {
		case "tcp":
			last = ProbeTCP(ctx, job)
		case "ssl":
			last = ProbeSSL(ctx, job)
		case "ping":
			last = ProbePing(ctx, job)
		case "snmp":
			last = ProbeSNMP(ctx, job)
		default:
			last = ProbeHTTP(ctx, job)
		}
		last.SiteID = job.ID
		last.CheckedAt = time.Now().UTC().Format(time.RFC3339)
		if last.Status != "down" {
			return last
		}
		if i+1 < attempts {
			select {
			case <-time.After(500 * time.Millisecond):
			case <-ctx.Done():
				return last
			}
		}
	}
	return last
}

func parseHostPort(raw string, explicitPort int, defaultPort int) (string, string, error) {
	cleaned := strings.TrimSpace(raw)
	if strings.Contains(cleaned, "://") {
		u, err := url.Parse(cleaned)
		if err != nil {
			return "", "", err
		}
		cleaned = u.Host
	} else {
		cleaned = strings.Split(cleaned, "/")[0]
	}

	if host, port, err := net.SplitHostPort(cleaned); err == nil {
		if explicitPort > 0 {
			return host, strconv.Itoa(explicitPort), nil
		}
		return host, port, nil
	}
	host := strings.Trim(cleaned, "[]")
	if host == "" {
		return "", "", fmt.Errorf("invalid target host: %q", raw)
	}
	port := defaultPort
	if explicitPort > 0 {
		port = explicitPort
	}
	return host, strconv.Itoa(port), nil
}

func statusMatches(code int, expected any) bool {
	if expected == nil {
		return code >= 200 && code <= 399
	}
	switch v := expected.(type) {
	case float64:
		return code == int(v)
	case int:
		return code == v
	case []any:
		if len(v) == 0 {
			return code >= 200 && code <= 399
		}
		for _, item := range v {
			if f, ok := item.(float64); ok && code == int(f) {
				return true
			}
			if n, ok := item.(int); ok && code == n {
				return true
			}
		}
		return false
	case []int:
		if len(v) == 0 {
			return code >= 200 && code <= 399
		}
		for _, n := range v {
			if code == n {
				return true
			}
		}
		return false
	default:
		return code >= 200 && code <= 399
	}
}

func lookupJsonPath(doc any, path string) (any, bool) {
	curr := doc
	parts := strings.Split(path, ".")
	for _, part := range parts {
		if part == "" {
			continue
		}
		switch node := curr.(type) {
		case map[string]any:
			val, ok := node[part]
			if !ok {
				return nil, false
			}
			curr = val
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil, false
			}
			curr = node[idx]
		default:
			return nil, false
		}
	}
	return curr, true
}

func checkJsonAssertions(body []byte, assertions []JsonAssertion) string {
	if len(assertions) == 0 {
		return ""
	}
	var doc any
	if err := json.Unmarshal(body, &doc); err != nil {
		return "Response body is not valid JSON"
	}
	for _, a := range assertions {
		val, ok := lookupJsonPath(doc, a.Path)
		if !ok {
			return fmt.Sprintf("JSON path %q not found", a.Path)
		}
		if a.Equals != nil {
			if fmt.Sprint(val) != fmt.Sprint(a.Equals) {
				return fmt.Sprintf("JSON %s=%v (expected %v)", a.Path, val, a.Equals)
			}
		}
		if a.Contains != "" {
			if !strings.Contains(fmt.Sprint(val), a.Contains) {
				return fmt.Sprintf("JSON %s does not contain %q", a.Path, a.Contains)
			}
		}
	}
	return ""
}

func extractSSLInfo(state *tls.ConnectionState, warnDays int) *SslInfo {
	if state == nil || len(state.PeerCertificates) == 0 {
		return nil
	}
	cert := state.PeerCertificates[0]
	days := int(math.Floor(time.Until(cert.NotAfter).Hours() / 24))
	return &SslInfo{
		ValidTo:       cert.NotAfter.UTC().Format(time.RFC3339),
		DaysRemaining: days,
		Issuer:        cert.Issuer.CommonName,
		Subject:       cert.Subject.CommonName,
		ExpiringSoon:  days <= warnDays,
	}
}

func ProbeHTTP(ctx context.Context, job MonitorJob) ProbeResult {
	timeout := effectiveTimeout(job)
	verifyTLS := true
	if job.VerifyTLS != nil {
		verifyTLS = *job.VerifyTLS
	}
	followRedirects := true
	if job.FollowRedirects != nil {
		followRedirects = *job.FollowRedirects
	}

	transport := &http.Transport{
		TLSClientConfig:   &tls.Config{InsecureSkipVerify: !verifyTLS},
		DisableKeepAlives: true,
	}
	client := &http.Client{
		Timeout:   timeout,
		Transport: transport,
	}
	if !followRedirects {
		client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}

	method := strings.ToUpper(strings.TrimSpace(job.Method))
	if method == "" {
		method = http.MethodGet
	}
	var bodyReader io.Reader
	if job.Body != "" {
		bodyReader = strings.NewReader(job.Body)
	}

	req, err := http.NewRequestWithContext(ctx, method, job.URL, bodyReader)
	if err != nil {
		return ProbeResult{Status: "down", Error: err.Error()}
	}
	req.Header.Set("User-Agent", "CyberSMA-Pulse-Agent/"+version)
	for k, v := range job.Headers {
		req.Header.Set(k, v)
	}

	start := time.Now()
	resp, err := client.Do(req)
	elapsedMs := time.Since(start).Milliseconds()
	if err != nil {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			Error:        err.Error(),
		}
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes))
	statusCode := resp.StatusCode
	var sslInfo *SslInfo
	if job.SSL && resp.TLS != nil {
		sslInfo = extractSSLInfo(resp.TLS, effectiveSSLWarnDays(job))
	}

	if !statusMatches(statusCode, job.ExpectedStatus) {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			HTTPStatus:   intPtr(statusCode),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("Unexpected HTTP status %d", statusCode),
		}
	}

	textBody := string(body)
	if job.Keyword != "" && !strings.Contains(textBody, job.Keyword) {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			HTTPStatus:   intPtr(statusCode),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("Keyword %q not found in response", job.Keyword),
		}
	}
	if job.KeywordAbsent != "" && strings.Contains(textBody, job.KeywordAbsent) {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			HTTPStatus:   intPtr(statusCode),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("Forbidden keyword %q found in response", job.KeywordAbsent),
		}
	}
	if jsonErr := checkJsonAssertions(body, job.ExpectJson); jsonErr != "" {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			HTTPStatus:   intPtr(statusCode),
			SSL:          sslInfo,
			Error:        jsonErr,
		}
	}

	degradedMs := effectiveDegradedMs(job)
	if degradedMs > 0 && elapsedMs > degradedMs {
		return ProbeResult{
			Status:       "degraded",
			ResponseTime: int64Ptr(elapsedMs),
			HTTPStatus:   intPtr(statusCode),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("Slow response: %dms > %dms", elapsedMs, degradedMs),
		}
	}
	if sslInfo != nil && sslInfo.DaysRemaining <= 0 {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			HTTPStatus:   intPtr(statusCode),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("TLS certificate expired (%dd)", sslInfo.DaysRemaining),
		}
	}
	if sslInfo != nil && sslInfo.ExpiringSoon {
		return ProbeResult{
			Status:       "degraded",
			ResponseTime: int64Ptr(elapsedMs),
			HTTPStatus:   intPtr(statusCode),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("TLS certificate expires in %d days", sslInfo.DaysRemaining),
		}
	}

	return ProbeResult{
		Status:       "up",
		ResponseTime: int64Ptr(elapsedMs),
		HTTPStatus:   intPtr(statusCode),
		SSL:          sslInfo,
	}
}

func ProbeTCP(ctx context.Context, job MonitorJob) ProbeResult {
	host, port, err := parseHostPort(job.URL, job.Port, 80)
	if err != nil {
		return ProbeResult{Status: "down", Error: err.Error()}
	}
	addr := net.JoinHostPort(host, port)
	dialer := &net.Dialer{Timeout: effectiveTimeout(job)}

	start := time.Now()
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	elapsedMs := time.Since(start).Milliseconds()
	if err != nil {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			Error:        fmt.Sprintf("TCP connect %s failed: %v", addr, err),
		}
	}
	_ = conn.Close()

	degradedMs := effectiveDegradedMs(job)
	if degradedMs > 0 && elapsedMs > degradedMs {
		return ProbeResult{
			Status:       "degraded",
			ResponseTime: int64Ptr(elapsedMs),
			Error:        fmt.Sprintf("Slow TCP connect: %dms > %dms", elapsedMs, degradedMs),
		}
	}
	return ProbeResult{Status: "up", ResponseTime: int64Ptr(elapsedMs)}
}

func ProbeSSL(ctx context.Context, job MonitorJob) ProbeResult {
	host, port, err := parseHostPort(job.URL, job.Port, 443)
	if err != nil {
		return ProbeResult{Status: "down", Error: err.Error()}
	}
	addr := net.JoinHostPort(host, port)
	dialer := &tls.Dialer{
		NetDialer: &net.Dialer{Timeout: effectiveTimeout(job)},
		Config: &tls.Config{
			ServerName:         host,
			InsecureSkipVerify: true, // inspect expiry even for self-signed / expired certs
		},
	}

	start := time.Now()
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	elapsedMs := time.Since(start).Milliseconds()
	if err != nil {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			Error:        fmt.Sprintf("TLS handshake %s failed: %v", addr, err),
		}
	}
	defer conn.Close()

	tlsConn, ok := conn.(*tls.Conn)
	if !ok {
		return ProbeResult{Status: "down", ResponseTime: int64Ptr(elapsedMs), Error: "not a TLS connection"}
	}
	state := tlsConn.ConnectionState()
	sslInfo := extractSSLInfo(&state, effectiveSSLWarnDays(job))
	if sslInfo == nil {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			Error:        "No peer TLS certificate returned",
		}
	}
	if sslInfo.DaysRemaining <= 0 {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("TLS certificate expired (%dd)", sslInfo.DaysRemaining),
		}
	}
	if sslInfo.ExpiringSoon {
		return ProbeResult{
			Status:       "degraded",
			ResponseTime: int64Ptr(elapsedMs),
			SSL:          sslInfo,
			Error:        fmt.Sprintf("TLS certificate expires in %d days", sslInfo.DaysRemaining),
		}
	}
	return ProbeResult{Status: "up", ResponseTime: int64Ptr(elapsedMs), SSL: sslInfo}
}

func parsePingRTT(output string) (int64, bool) {
	m := pingRTTRegex.FindStringSubmatch(output)
	if len(m) < 2 {
		return 0, false
	}
	val, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, false
	}
	return int64(math.Round(val)), true
}

func ProbePing(ctx context.Context, job MonitorJob) ProbeResult {
	host, _, err := parseHostPort(job.URL, 0, 0)
	if err != nil {
		return ProbeResult{Status: "down", Error: err.Error()}
	}
	timeout := effectiveTimeout(job)
	pCtx, cancel := context.WithTimeout(ctx, timeout+2*time.Second)
	defer cancel()

	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(pCtx, "ping", "-n", "1", "-w", strconv.FormatInt(timeout.Milliseconds(), 10), host)
	} else {
		sec := int(math.Ceil(timeout.Seconds()))
		if sec < 1 {
			sec = 1
		}
		cmd = exec.CommandContext(pCtx, "ping", "-c", "1", "-W", strconv.Itoa(sec), host)
	}

	start := time.Now()
	out, err := cmd.CombinedOutput()
	elapsedMs := time.Since(start).Milliseconds()
	if err != nil {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			Error:        fmt.Sprintf("Ping %s failed", host),
		}
	}
	rtt := elapsedMs
	if parsed, ok := parsePingRTT(string(out)); ok {
		rtt = parsed
	}
	degradedMs := effectiveDegradedMs(job)
	if degradedMs > 0 && rtt > degradedMs {
		return ProbeResult{
			Status:       "degraded",
			ResponseTime: int64Ptr(rtt),
			Error:        fmt.Sprintf("High ping latency: %dms > %dms", rtt, degradedMs),
		}
	}
	return ProbeResult{Status: "up", ResponseTime: int64Ptr(rtt)}
}
