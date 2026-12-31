package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Pure-Go RFC 1157 / RFC 3416 SNMPv1 & SNMPv2c GetRequest client (zero external dependencies).

const (
	tagInteger     byte = 0x02
	tagOctetString byte = 0x04
	tagNull        byte = 0x05
	tagOID         byte = 0x06
	tagSequence    byte = 0x30
	tagIpAddress   byte = 0x40
	tagCounter32   byte = 0x41
	tagGauge32     byte = 0x42
	tagTimeTicks   byte = 0x43
	tagCounter64   byte = 0x46
	tagGetRequest  byte = 0xA0
	tagGetResponse byte = 0xA2
	tagNoSuchObj   byte = 0x80
	tagNoSuchInst  byte = 0x81
	tagEndOfMib    byte = 0x82
)

// Well-known MIB OIDs used by built-in device presets.
const (
	oidSysDescr      = "1.3.6.1.2.1.1.1.0"
	oidSysUpTime     = "1.3.6.1.2.1.1.3.0"
	oidSysName       = "1.3.6.1.2.1.1.5.0"
	oidCpuLoadLinux  = "1.3.6.1.4.1.2021.11.11.0" // ssCpuIdle (100 - idle)
	oidMemTotalLinux = "1.3.6.1.4.1.2021.4.5.0"   // memTotalReal
	oidMemAvailLinux = "1.3.6.1.4.1.2021.4.6.0"   // memAvailReal
	oidSynologyCpu   = "1.3.6.1.4.1.6574.1.2.0"   // Synology systemStatus (1=normal,2=failed)
	oidUpsBatStatus  = "1.3.6.1.2.1.33.1.2.1.0"   // UPS-MIB upsBatteryStatus (2=normal,3=low,4=depleted)
	oidUpsBatCharge  = "1.3.6.1.2.1.33.1.2.4.0"   // UPS-MIB upsEstimatedChargeRemaining (%)
	oidUpsMinRemain  = "1.3.6.1.2.1.33.1.2.3.0"   // UPS-MIB upsEstimatedMinutesRemaining
	oidUpsOutSource  = "1.3.6.1.2.1.33.1.4.1.0"   // UPS-MIB upsOutputSource (3=normal,5=battery)
	oidPrinterState  = "1.3.6.1.2.1.25.3.5.1.1.1" // hrPrinterStatus (3=idle,4=printing,5=warmup)
	oidPrinterToner  = "1.3.6.1.2.1.43.11.1.1.9.1.1"
	oidPrinterMaxCap = "1.3.6.1.2.1.43.11.1.1.8.1.1"
	oidDiskSizeRoot  = "1.3.6.1.2.1.25.2.3.1.5.1" // hrStorageSize index 1
	oidDiskUsedRoot  = "1.3.6.1.2.1.25.2.3.1.6.1" // hrStorageUsed index 1
	oidDiskSizeAlt   = "1.3.6.1.2.1.25.2.3.1.5.31"
	oidDiskUsedAlt   = "1.3.6.1.2.1.25.2.3.1.6.31"
)

var snmpReqCounter int32 = 1

type snmpVarBind struct {
	OID   string
	Tag   byte
	Value any
}

func berEncodeLength(n int) []byte {
	if n < 0x80 {
		return []byte{byte(n)}
	}
	var tmp [4]byte
	i := len(tmp)
	for n > 0 {
		i--
		tmp[i] = byte(n & 0xFF)
		n >>= 8
	}
	out := make([]byte, 1+len(tmp)-i)
	out[0] = 0x80 | byte(len(tmp)-i)
	copy(out[1:], tmp[i:])
	return out
}

func berWrap(tag byte, content []byte) []byte {
	lenBytes := berEncodeLength(len(content))
	out := make([]byte, 0, 1+len(lenBytes)+len(content))
	out = append(out, tag)
	out = append(out, lenBytes...)
	out = append(out, content...)
	return out
}

func berEncodeInt(v int64) []byte {
	if v == 0 {
		return berWrap(tagInteger, []byte{0})
	}
	var buf [8]byte
	i := len(buf)
	for {
		i--
		buf[i] = byte(v & 0xFF)
		v >>= 8
		if (v == 0 && (buf[i]&0x80) == 0) || (v == -1 && (buf[i]&0x80) != 0) {
			break
		}
	}
	return berWrap(tagInteger, buf[i:])
}

func berEncodeBase128(v uint64) []byte {
	if v == 0 {
		return []byte{0}
	}
	var tmp [10]byte
	i := len(tmp)
	for v > 0 {
		i--
		b := byte(v & 0x7F)
		if i < len(tmp)-1 {
			b |= 0x80
		}
		tmp[i] = b
		v >>= 7
	}
	return tmp[i:]
}

func parseOIDInts(oid string) ([]uint64, error) {
	clean := strings.TrimPrefix(strings.TrimSpace(oid), ".")
	if clean == "" {
		return nil, errors.New("empty OID")
	}
	parts := strings.Split(clean, ".")
	if len(parts) < 2 {
		return nil, fmt.Errorf("invalid OID: %s", oid)
	}
	out := make([]uint64, 0, len(parts))
	for _, p := range parts {
		n, err := strconv.ParseUint(p, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid OID segment %q in %s", p, oid)
		}
		out = append(out, n)
	}
	return out, nil
}

func berEncodeOID(oid string) ([]byte, error) {
	nums, err := parseOIDInts(oid)
	if err != nil {
		return nil, err
	}
	if nums[0] > 2 || (nums[0] < 2 && nums[1] >= 40) {
		return nil, fmt.Errorf("invalid OID prefix: %s", oid)
	}
	var body bytes.Buffer
	body.Write(berEncodeBase128(nums[0]*40 + nums[1]))
	for _, n := range nums[2:] {
		body.Write(berEncodeBase128(n))
	}
	return berWrap(tagOID, body.Bytes()), nil
}

func buildSnmpGetPacket(version int, community string, reqID int32, oids []string) ([]byte, error) {
	var varBinds bytes.Buffer
	for _, oid := range oids {
		encOID, err := berEncodeOID(oid)
		if err != nil {
			return nil, err
		}
		var pair bytes.Buffer
		pair.Write(encOID)
		pair.Write([]byte{tagNull, 0x00})
		varBinds.Write(berWrap(tagSequence, pair.Bytes()))
	}

	var pdu bytes.Buffer
	pdu.Write(berEncodeInt(int64(reqID)))
	pdu.Write(berEncodeInt(0)) // error-status
	pdu.Write(berEncodeInt(0)) // error-index
	pdu.Write(berWrap(tagSequence, varBinds.Bytes()))

	var msg bytes.Buffer
	msg.Write(berEncodeInt(int64(version)))
	msg.Write(berWrap(tagOctetString, []byte(community)))
	msg.Write(berWrap(tagGetRequest, pdu.Bytes()))
	return berWrap(tagSequence, msg.Bytes()), nil
}

func berReadTLV(data []byte, pos int) (tag byte, val []byte, next int, err error) {
	if pos >= len(data) {
		return 0, nil, pos, errors.New("unexpected end of BER data")
	}
	tag = data[pos]
	pos++
	if pos >= len(data) {
		return 0, nil, pos, errors.New("missing BER length")
	}
	lb := int(data[pos])
	pos++
	length := lb
	if lb&0x80 != 0 {
		numOctets := lb & 0x7F
		if numOctets == 0 || numOctets > 4 || pos+numOctets > len(data) {
			return 0, nil, pos, errors.New("invalid BER length encoding")
		}
		length = 0
		for i := 0; i < numOctets; i++ {
			length = (length << 8) | int(data[pos+i])
		}
		pos += numOctets
	}
	if length < 0 || pos+length > len(data) {
		return 0, nil, pos, errors.New("BER value exceeds packet size")
	}
	return tag, data[pos : pos+length], pos + length, nil
}

func berDecodeInt(val []byte) int64 {
	if len(val) == 0 {
		return 0
	}
	var out int64
	if val[0]&0x80 != 0 {
		out = -1
	}
	for _, b := range val {
		out = (out << 8) | int64(b)
	}
	return out
}

func berDecodeUint(val []byte) uint64 {
	var out uint64
	for _, b := range val {
		out = (out << 8) | uint64(b)
	}
	return out
}

func berDecodeOID(val []byte) string {
	if len(val) == 0 {
		return ""
	}
	first := int(val[0])
	parts := make([]string, 0, len(val)+1)
	if first < 40 {
		parts = append(parts, "0", strconv.Itoa(first))
	} else if first < 80 {
		parts = append(parts, "1", strconv.Itoa(first-40))
	} else {
		parts = append(parts, "2", strconv.Itoa(first-80))
	}
	var acc uint64
	for _, b := range val[1:] {
		acc = (acc << 7) | uint64(b&0x7F)
		if b&0x80 == 0 {
			parts = append(parts, strconv.FormatUint(acc, 10))
			acc = 0
		}
	}
	return strings.Join(parts, ".")
}

func decodeSnmpGetResponse(packet []byte) (int32, int64, []snmpVarBind, error) {
	tag, msgBody, _, err := berReadTLV(packet, 0)
	if err != nil || tag != tagSequence {
		return 0, 0, nil, errors.New("invalid SNMP response envelope")
	}
	pos := 0
	// version
	_, _, pos, err = berReadTLV(msgBody, pos)
	if err != nil {
		return 0, 0, nil, err
	}
	// community
	_, _, pos, err = berReadTLV(msgBody, pos)
	if err != nil {
		return 0, 0, nil, err
	}
	// PDU
	pduTag, pduBody, _, err := berReadTLV(msgBody, pos)
	if err != nil || pduTag != tagGetResponse {
		return 0, 0, nil, errors.New("unexpected SNMP PDU type")
	}
	p := 0
	_, reqIDVal, p, err := berReadTLV(pduBody, p)
	if err != nil {
		return 0, 0, nil, err
	}
	reqID := int32(berDecodeInt(reqIDVal))

	_, errStatVal, p, err := berReadTLV(pduBody, p)
	if err != nil {
		return 0, 0, nil, err
	}
	errStat := berDecodeInt(errStatVal)

	// error-index
	_, _, p, err = berReadTLV(pduBody, p)
	if err != nil {
		return 0, 0, nil, err
	}

	vbTag, vbBody, _, err := berReadTLV(pduBody, p)
	if err != nil || vbTag != tagSequence {
		return reqID, errStat, nil, errors.New("missing varbind list")
	}

	binds := make([]snmpVarBind, 0, 8)
	vp := 0
	for vp < len(vbBody) {
		seqTag, itemBody, nextVp, err := berReadTLV(vbBody, vp)
		if err != nil || seqTag != tagSequence {
			break
		}
		vp = nextVp
		oTag, oVal, ip, err := berReadTLV(itemBody, 0)
		if err != nil || oTag != tagOID {
			continue
		}
		vTag, vVal, _, err := berReadTLV(itemBody, ip)
		if err != nil {
			continue
		}
		oid := berDecodeOID(oVal)
		var decoded any
		switch vTag {
		case tagInteger:
			decoded = berDecodeInt(vVal)
		case tagCounter32, tagGauge32, tagTimeTicks, tagCounter64:
			decoded = berDecodeUint(vVal)
		case tagOctetString:
			decoded = strings.TrimSpace(string(vVal))
		case tagOID:
			decoded = berDecodeOID(vVal)
		case tagIpAddress:
			if len(vVal) == 4 {
				decoded = net.IP(vVal).String()
			}
		case tagNull, tagNoSuchObj, tagNoSuchInst, tagEndOfMib:
			decoded = nil
		default:
			decoded = nil
		}
		binds = append(binds, snmpVarBind{OID: oid, Tag: vTag, Value: decoded})
	}
	return reqID, errStat, binds, nil
}

func snmpGet(ctx context.Context, addr string, version int, community string, oids []string, timeout time.Duration) ([]snmpVarBind, error) {
	dialer := net.Dialer{Timeout: timeout}
	conn, err := dialer.DialContext(ctx, "udp", addr)
	if err != nil {
		return nil, err
	}
	defer conn.Close()

	reqID := atomic.AddInt32(&snmpReqCounter, 1)
	if reqID <= 0 {
		reqID = 1
	}
	pkt, err := buildSnmpGetPacket(version, community, reqID, oids)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(timeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	_ = conn.SetDeadline(deadline)

	if _, err := conn.Write(pkt); err != nil {
		return nil, err
	}
	buf := make([]byte, 8192)
	n, err := conn.Read(buf)
	if err != nil {
		return nil, err
	}
	gotID, errStat, binds, err := decodeSnmpGetResponse(buf[:n])
	if err != nil {
		return nil, err
	}
	if gotID != reqID && gotID != 0 {
		return nil, fmt.Errorf("SNMP request ID mismatch (got %d, want %d)", gotID, reqID)
	}
	if errStat != 0 {
		// In SNMPv1/v2c, partial noSuchName errors can still happen for optional MIB OIDs.
		if version == 0 && errStat == 2 {
			return binds, nil
		}
		return binds, fmt.Errorf("SNMP error status %d", errStat)
	}
	return binds, nil
}

// snmpGetSafe queries OIDs together first, then falls back to per-OID queries when a device
// rejects optional OIDs (common on SNMPv1 agents).
func snmpGetSafe(ctx context.Context, addr string, version int, community string, oids []string, timeout time.Duration) (map[string]snmpVarBind, error) {
	out := make(map[string]snmpVarBind, len(oids))
	if len(oids) == 0 {
		return out, nil
	}
	binds, err := snmpGet(ctx, addr, version, community, oids, timeout)
	if err == nil {
		for _, b := range binds {
			out[b.OID] = b
		}
		return out, nil
	}
	var lastErr = err
	for _, oid := range oids {
		single, sErr := snmpGet(ctx, addr, version, community, []string{oid}, timeout)
		if sErr == nil && len(single) > 0 {
			out[single[0].OID] = single[0]
		} else if sErr != nil {
			lastErr = sErr
		}
	}
	if len(out) > 0 {
		return out, nil
	}
	return out, lastErr
}

func toFloat(v any) (float64, bool) {
	switch t := v.(type) {
	case int:
		return float64(t), true
	case int32:
		return float64(t), true
	case int64:
		return float64(t), true
	case uint:
		return float64(t), true
	case uint32:
		return float64(t), true
	case uint64:
		return float64(t), true
	case float64:
		return t, true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
		return f, err == nil
	default:
		return 0, false
	}
}

func oidsForPreset(cfg *SnmpJobConfig) []string {
	switch cfg.Preset {
	case "ups":
		return []string{oidSysName, oidSysUpTime, oidUpsBatStatus, oidUpsBatCharge, oidUpsMinRemain, oidUpsOutSource}
	case "nas_server":
		return []string{oidSysName, oidSysUpTime, oidCpuLoadLinux, oidMemTotalLinux, oidMemAvailLinux, oidDiskSizeRoot, oidDiskUsedRoot, oidDiskSizeAlt, oidDiskUsedAlt, oidSynologyCpu}
	case "printer":
		return []string{oidSysName, oidSysUpTime, oidPrinterState, oidPrinterToner, oidPrinterMaxCap}
	case "custom_oid":
		seen := make(map[string]bool)
		out := []string{oidSysUpTime}
		for _, r := range cfg.OIDs {
			clean := strings.TrimPrefix(strings.TrimSpace(r.OID), ".")
			if clean != "" && !seen[clean] {
				seen[clean] = true
				out = append(out, clean)
			}
		}
		return out
	default: // network_device
		return []string{oidSysName, oidSysDescr, oidSysUpTime, oidCpuLoadLinux, oidMemTotalLinux, oidMemAvailLinux}
	}
}

func compareRule(val any, operator string, target any) bool {
	if operator == "contains" {
		return strings.Contains(strings.ToLower(fmt.Sprint(val)), strings.ToLower(fmt.Sprint(target)))
	}
	vf, vOK := toFloat(val)
	tf, tOK := toFloat(target)
	if vOK && tOK {
		switch operator {
		case "gt":
			return vf > tf
		case "gte":
			return vf >= tf
		case "lt":
			return vf < tf
		case "lte":
			return vf <= tf
		case "eq":
			return vf == tf
		case "neq":
			return vf != tf
		}
	}
	vs := strings.TrimSpace(fmt.Sprint(val))
	ts := strings.TrimSpace(fmt.Sprint(target))
	switch operator {
	case "eq":
		return vs == ts
	case "neq":
		return vs != ts
	}
	return false
}

func ProbeSNMP(ctx context.Context, job MonitorJob) ProbeResult {
	cfg := job.SNMP
	if cfg == nil {
		cfg = &SnmpJobConfig{
			Version:   "2c",
			Port:      161,
			Preset:    "network_device",
			Community: "public",
		}
	}
	port := cfg.Port
	if port <= 0 || port > 65535 {
		port = 161
	}
	host, portStr, err := parseHostPort(job.URL, port, 161)
	if err != nil {
		return ProbeResult{Status: "down", Error: err.Error()}
	}
	addr := net.JoinHostPort(host, portStr)
	ver := 1 // SNMPv2c
	if cfg.Version == "1" {
		ver = 0
	}
	community := cfg.Community
	if community == "" {
		community = "public"
	}
	timeout := effectiveTimeout(job)
	if timeout > 8*time.Second {
		timeout = 8 * time.Second
	}

	oids := oidsForPreset(cfg)
	start := time.Now()
	values, err := snmpGetSafe(ctx, addr, ver, community, oids, timeout)
	elapsedMs := time.Since(start).Milliseconds()
	if err != nil {
		return ProbeResult{
			Status:       "down",
			ResponseTime: int64Ptr(elapsedMs),
			Error:        fmt.Sprintf("SNMP %s unreachable: %v", addr, err),
		}
	}

	metrics := map[string]any{
		"preset": cfg.Preset,
	}
	status := "up"
	reasons := make([]string, 0, 3)
	degrade := func(msg string) {
		if status == "up" {
			status = "degraded"
		}
		reasons = append(reasons, msg)
	}
	fail := func(msg string) {
		status = "down"
		reasons = append(reasons, msg)
	}

	if b, ok := values[oidSysName]; ok && b.Value != nil {
		if s := strings.TrimSpace(fmt.Sprint(b.Value)); s != "" {
			metrics["sysName"] = s
		}
	}
	if b, ok := values[oidSysUpTime]; ok && b.Value != nil {
		if ticks, ok := toFloat(b.Value); ok {
			metrics["uptimeSec"] = int64(math.Round(ticks / 100.0))
		}
	}

	// CPU (%)
	if b, ok := values[oidCpuLoadLinux]; ok && b.Value != nil {
		if idle, ok := toFloat(b.Value); ok && idle >= 0 && idle <= 100 {
			cpuPct := math.Round((100.0 - idle) * 10) / 10
			metrics["cpuPct"] = cpuPct
			warn := cfg.CpuWarnPct
			if warn <= 0 {
				warn = 85
			}
			if cpuPct >= float64(warn) {
				degrade(fmt.Sprintf("CPU %.0f%% >= %d%%", cpuPct, warn))
			}
		}
	}

	// Memory (%)
	if totalB, tOK := values[oidMemTotalLinux]; tOK && totalB.Value != nil {
		if availB, aOK := values[oidMemAvailLinux]; aOK && availB.Value != nil {
			total, ok1 := toFloat(totalB.Value)
			avail, ok2 := toFloat(availB.Value)
			if ok1 && ok2 && total > 0 && avail >= 0 {
				memPct := math.Round(((total-avail)/total)*1000) / 10
				metrics["memPct"] = memPct
				warn := cfg.MemWarnPct
				if warn <= 0 {
					warn = 85
				}
				if memPct >= float64(warn) {
					degrade(fmt.Sprintf("Memory %.0f%% >= %d%%", memPct, warn))
				}
			}
		}
	}

	switch cfg.Preset {
	case "ups":
		if b, ok := values[oidUpsBatCharge]; ok && b.Value != nil {
			if pct, ok := toFloat(b.Value); ok && pct >= 0 && pct <= 100 {
				metrics["batteryPct"] = math.Round(pct*10) / 10
				warn := cfg.BatteryWarnPct
				if warn <= 0 {
					warn = 30
				}
				if pct < float64(warn) {
					degrade(fmt.Sprintf("UPS battery low: %.0f%%", pct))
				}
			}
		}
		if b, ok := values[oidUpsMinRemain]; ok && b.Value != nil {
			if mins, ok := toFloat(b.Value); ok {
				metrics["batteryMinRemain"] = int64(math.Round(mins))
			}
		}
		if b, ok := values[oidUpsOutSource]; ok && b.Value != nil {
			if src, ok := toFloat(b.Value); ok && int(src) == 5 {
				metrics["onBattery"] = true
				degrade("UPS running on battery power")
			}
		}
		if b, ok := values[oidUpsBatStatus]; ok && b.Value != nil {
			if st, ok := toFloat(b.Value); ok {
				if int(st) == 4 {
					fail("UPS battery depleted")
				} else if int(st) == 3 {
					degrade("UPS battery low")
				}
			}
		}

	case "nas_server":
		computeDiskPct := func(sizeOID, usedOID string) (float64, bool) {
			sb, ok1 := values[sizeOID]
			ub, ok2 := values[usedOID]
			if !ok1 || !ok2 || sb.Value == nil || ub.Value == nil {
				return 0, false
			}
			s, ok1 := toFloat(sb.Value)
			u, ok2 := toFloat(ub.Value)
			if !ok1 || !ok2 || s <= 0 {
				return 0, false
			}
			return math.Round((u/s)*1000) / 10, true
		}
		diskPct, dOK := computeDiskPct(oidDiskSizeAlt, oidDiskUsedAlt)
		if !dOK {
			diskPct, dOK = computeDiskPct(oidDiskSizeRoot, oidDiskUsedRoot)
		}
		if dOK {
			metrics["diskMaxPct"] = diskPct
			warn := cfg.DiskWarnPct
			if warn <= 0 {
				warn = 85
			}
			crit := cfg.DiskCritPct
			if crit <= 0 {
				crit = 95
			}
			if diskPct >= float64(crit) {
				fail(fmt.Sprintf("Disk usage %.0f%% >= %d%%", diskPct, crit))
			} else if diskPct >= float64(warn) {
				degrade(fmt.Sprintf("Disk usage %.0f%% >= %d%%", diskPct, warn))
			}
		}
		if b, ok := values[oidSynologyCpu]; ok && b.Value != nil {
			if st, ok := toFloat(b.Value); ok && int(st) == 2 {
				fail("NAS system status failed")
			}
		}

	case "printer":
		if tb, ok := values[oidPrinterToner]; ok && tb.Value != nil {
			if cur, ok1 := toFloat(tb.Value); ok1 && cur >= 0 {
				pct := cur
				if mb, ok2 := values[oidPrinterMaxCap]; ok2 && mb.Value != nil {
					if maxCap, ok3 := toFloat(mb.Value); ok3 && maxCap > 0 {
						pct = math.Round((cur/maxCap)*1000) / 10
					}
				}
				if pct >= 0 && pct <= 100 {
					metrics["tonerPct"] = pct
					if pct < 15 {
						degrade(fmt.Sprintf("Printer toner low: %.0f%%", pct))
					}
				}
			}
		}
		if sb, ok := values[oidPrinterState]; ok && sb.Value != nil {
			if st, ok := toFloat(sb.Value); ok {
				switch int(st) {
				case 3:
					metrics["printerState"] = "idle"
				case 4:
					metrics["printerState"] = "printing"
				case 5:
					metrics["printerState"] = "warmup"
				default:
					metrics["printerState"] = fmt.Sprintf("code_%d", int(st))
				}
			}
		}

	case "custom_oid":
		for _, rule := range cfg.OIDs {
			clean := strings.TrimPrefix(strings.TrimSpace(rule.OID), ".")
			b, ok := values[clean]
			if !ok || b.Value == nil {
				fail(fmt.Sprintf("Missing OID %s", clean))
				continue
			}
			label := rule.Label
			if label == "" {
				label = clean
			}
			metrics[label] = b.Value
			op := rule.Operator
			if op != "" {
				if rule.CritValue != nil && compareRule(b.Value, op, rule.CritValue) {
					fail(fmt.Sprintf("%s=%v triggered critical (%s %v)", label, b.Value, op, rule.CritValue))
				} else if rule.WarnValue != nil && compareRule(b.Value, op, rule.WarnValue) {
					degrade(fmt.Sprintf("%s=%v triggered warning (%s %v)", label, b.Value, op, rule.WarnValue))
				}
			}
		}
	}

	res := ProbeResult{
		Status:       status,
		ResponseTime: int64Ptr(elapsedMs),
		Metrics:      metrics,
	}
	if len(reasons) > 0 {
		res.Error = strings.Join(reasons, "; ")
	}
	return res
}
