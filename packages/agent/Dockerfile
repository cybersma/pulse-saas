FROM golang:1.22-alpine AS builder
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download
COPY *.go ./
ARG VERSION=docker
RUN CGO_ENABLED=0 go build -ldflags "-s -w -X main.version=${VERSION}" -o /pulse-agent .

FROM alpine:3.20
RUN apk add --no-cache ca-certificates iputils tzdata
COPY --from=builder /pulse-agent /usr/local/bin/pulse-agent
# Optional environment variables:
#   PULSE_URL=https://pulse.example.com
#   PULSE_TOKEN=pla_...
#   PULSE_POLL_INTERVAL_SEC=300
#   PULSE_AGENT_RELAY_ADDR=:9191  (optional LAN heartbeat relay for air-gapped servers)
ENTRYPOINT ["/usr/local/bin/pulse-agent"]
