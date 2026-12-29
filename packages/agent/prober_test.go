package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestProbeHTTPAssertions(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok","nested":{"count":3},"message":"hello lan"}`))
	}))
	defer srv.Close()

	res := ProbeOne(context.Background(), MonitorJob{
		ID:             "lan-api",
		URL:            srv.URL,
		Type:           "http",
		ExpectedStatus: 200,
		Keyword:        "hello lan",
		KeywordAbsent:  "error",
		ExpectJson: []JsonAssertion{
			{Path: "status", Equals: "ok"},
			{Path: "nested.count", Equals: 3},
			{Path: "message", Contains: "lan"},
		},
		TimeoutMs:           5000,
		DegradedThresholdMs: 2000,
	})
	if res.Status != "up" {
		t.Fatalf("expected up, got %s (%s)", res.Status, res.Error)
	}

	mismatch := ProbeOne(context.Background(), MonitorJob{
		ID:             "lan-api",
		URL:            srv.URL,
		Type:           "http",
		ExpectedStatus: 201,
		TimeoutMs:      5000,
	})
	if mismatch.Status != "down" {
		t.Fatalf("expected down on status mismatch, got %s", mismatch.Status)
	}

	forbidden := ProbeOne(context.Background(), MonitorJob{
		ID:            "lan-api",
		URL:           srv.URL,
		Type:          "http",
		KeywordAbsent: "hello lan",
		TimeoutMs:     5000,
	})
	if forbidden.Status != "down" {
		t.Fatalf("expected down on forbidden keyword, got %s", forbidden.Status)
	}
}

func TestProbeHTTPDegraded(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(80 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	res := ProbeOne(context.Background(), MonitorJob{
		ID:                  "slow",
		URL:                 srv.URL,
		Type:                "http",
		TimeoutMs:           5000,
		DegradedThresholdMs: 20,
	})
	if res.Status != "degraded" {
		t.Fatalf("expected degraded, got %s (%s)", res.Status, res.Error)
	}
}

func TestProbeTCP(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	addr := ln.Addr().String()
	go func() {
		conn, _ := ln.Accept()
		if conn != nil {
			_ = conn.Close()
		}
	}()
	defer ln.Close()

	okRes := ProbeTCP(context.Background(), MonitorJob{ID: "tcp-ok", URL: addr, Type: "tcp", TimeoutMs: 3000})
	if okRes.Status != "up" {
		t.Fatalf("expected tcp up, got %s (%s)", okRes.Status, okRes.Error)
	}

	_ = ln.Close()
	failRes := ProbeTCP(context.Background(), MonitorJob{ID: "tcp-fail", URL: addr, Type: "tcp", TimeoutMs: 1000})
	if failRes.Status != "down" {
		t.Fatalf("expected tcp down, got %s", failRes.Status)
	}
}

func TestParsePingRTT(t *testing.T) {
	cases := []struct {
		name string
		out  string
		want int64
		ok   bool
	}{
		{"linux", "64 bytes from 192.168.1.1: icmp_seq=1 ttl=64 time=1.42 ms", 1, true},
		{"windows-eq", "Reply from 192.168.1.1: bytes=32 time=12ms TTL=64", 12, true},
		{"windows-lt", "Reply from 192.168.1.1: bytes=32 time<1ms TTL=64", 1, true},
		{"invalid", "Request timed out.", 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := parsePingRTT(tc.out)
			if ok != tc.ok || got != tc.want {
				t.Fatalf("parsePingRTT(%q) = (%d, %v), want (%d, %v)", tc.out, got, ok, tc.want, tc.ok)
			}
		})
	}
}
