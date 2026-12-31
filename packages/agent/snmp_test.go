package main

import (
	"bytes"
	"context"
	"net"
	"testing"
	"time"
)

func buildMockSnmpResponse(reqPacket []byte, values map[string]snmpVarBind) []byte {
	tag, msgBody, _, err := berReadTLV(reqPacket, 0)
	if err != nil || tag != tagSequence {
		return nil
	}
	pos := 0
	_, verVal, pos, _ := berReadTLV(msgBody, pos)
	_, commVal, pos, _ := berReadTLV(msgBody, pos)
	_, pduBody, _, _ := berReadTLV(msgBody, pos)

	p := 0
	_, reqIDVal, p, _ := berReadTLV(pduBody, p)
	_, _, p, _ = berReadTLV(pduBody, p)
	_, _, p, _ = berReadTLV(pduBody, p)
	_, vbBody, _, _ := berReadTLV(pduBody, p)

	var outBinds bytes.Buffer
	vp := 0
	for vp < len(vbBody) {
		_, itemBody, nextVp, err := berReadTLV(vbBody, vp)
		if err != nil {
			break
		}
		vp = nextVp
		_, oVal, _, err := berReadTLV(itemBody, 0)
		if err != nil {
			continue
		}
		oid := berDecodeOID(oVal)
		encOID, _ := berEncodeOID(oid)

		var pair bytes.Buffer
		pair.Write(encOID)
		if vb, ok := values[oid]; ok {
			switch v := vb.Value.(type) {
			case int64:
				pair.Write(berEncodeInt(v))
			case string:
				pair.Write(berWrap(tagOctetString, []byte(v)))
			case uint64:
				pair.Write(berWrap(vb.Tag, berEncodeUintBytes(v)))
			default:
				pair.Write([]byte{tagNull, 0x00})
			}
		} else {
			pair.Write([]byte{tagNoSuchObj, 0x00})
		}
		outBinds.Write(berWrap(tagSequence, pair.Bytes()))
	}

	var respPDU bytes.Buffer
	respPDU.Write(berWrap(tagInteger, reqIDVal))
	respPDU.Write(berEncodeInt(0))
	respPDU.Write(berEncodeInt(0))
	respPDU.Write(berWrap(tagSequence, outBinds.Bytes()))

	var msg bytes.Buffer
	msg.Write(berWrap(tagInteger, verVal))
	msg.Write(berWrap(tagOctetString, commVal))
	msg.Write(berWrap(tagGetResponse, respPDU.Bytes()))
	return berWrap(tagSequence, msg.Bytes())
}

func berEncodeUintBytes(v uint64) []byte {
	if v == 0 {
		return []byte{0}
	}
	var buf [8]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte(v & 0xFF)
		v >>= 8
	}
	return buf[i:]
}

func startMockSnmpServer(t *testing.T, values map[string]snmpVarBind) (int, func()) {
	t.Helper()
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen udp: %v", err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 4096)
		for {
			_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
			n, addr, err := conn.ReadFrom(buf)
			if err != nil {
				if ne, ok := err.(net.Error); ok && ne.Timeout() {
					continue
				}
				return
			}
			resp := buildMockSnmpResponse(buf[:n], values)
			if resp != nil {
				_, _ = conn.WriteTo(resp, addr)
			}
		}
	}()
	port := conn.LocalAddr().(*net.UDPAddr).Port
	return port, func() {
		_ = conn.Close()
		<-done
	}
}

func TestProbeSNMPNetworkDevice(t *testing.T) {
	port, stop := startMockSnmpServer(t, map[string]snmpVarBind{
		oidSysName:       {OID: oidSysName, Tag: tagOctetString, Value: "core-sw-01"},
		oidSysUpTime:     {OID: oidSysUpTime, Tag: tagTimeTicks, Value: uint64(360000)},
		oidCpuLoadLinux:  {OID: oidCpuLoadLinux, Tag: tagInteger, Value: int64(75)},
		oidMemTotalLinux: {OID: oidMemTotalLinux, Tag: tagInteger, Value: int64(1000)},
		oidMemAvailLinux: {OID: oidMemAvailLinux, Tag: tagInteger, Value: int64(400)},
	})
	defer stop()

	res := ProbeSNMP(context.Background(), MonitorJob{
		ID:        "sw-1",
		URL:       "127.0.0.1",
		Type:      "snmp",
		TimeoutMs: 2000,
		SNMP: &SnmpJobConfig{
			Version:   "2c",
			Port:      port,
			Preset:    "network_device",
			Community: "public",
		},
	})
	if res.Status != "up" {
		t.Fatalf("expected up, got %s (%s)", res.Status, res.Error)
	}
	if res.Metrics["sysName"] != "core-sw-01" {
		t.Fatalf("expected sysName core-sw-01, got %v", res.Metrics["sysName"])
	}
	if res.Metrics["cpuPct"] != float64(25) {
		t.Fatalf("expected cpuPct 25, got %v", res.Metrics["cpuPct"])
	}
	if res.Metrics["memPct"] != float64(60) {
		t.Fatalf("expected memPct 60, got %v", res.Metrics["memPct"])
	}
}

func TestProbeSNMPUpsOnBattery(t *testing.T) {
	port, stop := startMockSnmpServer(t, map[string]snmpVarBind{
		oidSysName:      {OID: oidSysName, Tag: tagOctetString, Value: "ups-rack-1"},
		oidUpsBatCharge: {OID: oidUpsBatCharge, Tag: tagInteger, Value: int64(22)},
		oidUpsOutSource: {OID: oidUpsOutSource, Tag: tagInteger, Value: int64(5)},
		oidUpsBatStatus: {OID: oidUpsBatStatus, Tag: tagInteger, Value: int64(3)},
	})
	defer stop()

	res := ProbeSNMP(context.Background(), MonitorJob{
		ID:        "ups-1",
		URL:       "127.0.0.1",
		Type:      "snmp",
		TimeoutMs: 2000,
		SNMP: &SnmpJobConfig{
			Version:        "2c",
			Port:           port,
			Preset:         "ups",
			Community:      "public",
			BatteryWarnPct: 30,
		},
	})
	if res.Status != "degraded" {
		t.Fatalf("expected degraded, got %s (%s)", res.Status, res.Error)
	}
	if res.Metrics["onBattery"] != true {
		t.Fatalf("expected onBattery true, got %v", res.Metrics["onBattery"])
	}
}

func TestProbeSNMPCustomOID(t *testing.T) {
	customOID := "1.3.6.1.4.1.99999.1.1.0"
	port, stop := startMockSnmpServer(t, map[string]snmpVarBind{
		oidSysUpTime: {OID: oidSysUpTime, Tag: tagTimeTicks, Value: uint64(12000)},
		customOID:    {OID: customOID, Tag: tagInteger, Value: int64(92)},
	})
	defer stop()

	res := ProbeSNMP(context.Background(), MonitorJob{
		ID:        "custom-1",
		URL:       "127.0.0.1",
		Type:      "snmp",
		TimeoutMs: 2000,
		SNMP: &SnmpJobConfig{
			Version:   "2c",
			Port:      port,
			Preset:    "custom_oid",
			Community: "public",
			OIDs: []SnmpOidRule{
				{
					OID:       customOID,
					Label:     "tempC",
					Operator:  "gte",
					WarnValue: 70,
					CritValue: 90,
				},
			},
		},
	})
	if res.Status != "down" {
		t.Fatalf("expected down for critical custom OID, got %s (%s)", res.Status, res.Error)
	}
	if res.Metrics["tempC"] != int64(92) {
		t.Fatalf("expected tempC 92, got %v", res.Metrics["tempC"])
	}
}
