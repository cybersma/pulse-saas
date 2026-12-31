package main

import (
	"context"
	"io"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"
)

var relayPingPathRegex = regexp.MustCompile(`^/ping/([A-Za-z0-9_-]{8,80})(?:/(start|fail))?$`)

// StartHeartbeatRelay runs an optional lightweight HTTP listener inside the LAN
// so air-gapped servers/NAS devices without direct Internet access can report
// backup heartbeats to this agent, which forwards them over HTTPS to Pulse.
func StartHeartbeatRelay(ctx context.Context, listenAddr string, serverURL string, httpClient *http.Client) error {
	baseURL := strings.TrimRight(serverURL, "/")
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"relay":true}`))
			return
		}
		m := relayPingPathRegex.FindStringSubmatch(r.URL.Path)
		if len(m) < 2 {
			http.Error(w, "Not found", http.StatusNotFound)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		targetPath := "/api/ping/" + m[1]
		if len(m) >= 3 && m[2] != "" {
			targetPath += "/" + m[2]
		}
		targetURL := baseURL + targetPath
		if r.URL.RawQuery != "" {
			targetURL += "?" + r.URL.RawQuery
		}

		var body io.Reader
		if r.Method == http.MethodPost && r.Body != nil {
			body = io.LimitReader(r.Body, 4096)
		}
		fwdReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, body)
		if err != nil {
			http.Error(w, "Invalid relay request", http.StatusBadRequest)
			return
		}
		if ct := r.Header.Get("Content-Type"); ct != "" {
			fwdReq.Header.Set("Content-Type", ct)
		}

		resp, err := httpClient.Do(fwdReq)
		if err != nil {
			log.Printf("warn: relay forward failed: %v", err)
			http.Error(w, "Upstream Pulse unreachable", http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()

		w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, io.LimitReader(resp.Body, 4096))
	})

	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
	}

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	log.Printf("heartbeat relay listening on http://%s -> %s/api/ping/*", listenAddr, baseURL)
	err := srv.ListenAndServe()
	if err == http.ErrServerClosed {
		return nil
	}
	return err
}
