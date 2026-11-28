package wg

import (
	"bufio"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net"
	"strconv"
	"strings"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"
)

// UAPI conversion for an in-process wireguard-go device (device.IpcGet / device.IpcSet), the
// cross-platform configuration protocol (https://www.wireguard.com/xplatform/). The Windows host
// configures its device this way instead of going through wgctrl and a named pipe.

// uapiSetString encodes cfg as a UAPI "set" operation (without the "set=1" line and the final blank line).
func uapiSetString(cfg wgtypes.Config) string {
	var b strings.Builder
	line := func(k, v string) { b.WriteString(k + "=" + v + "\n") }
	key := func(k wgtypes.Key) string { return hex.EncodeToString(k[:]) }
	if cfg.PrivateKey != nil {
		line("private_key", key(*cfg.PrivateKey))
	}
	if cfg.ListenPort != nil {
		line("listen_port", strconv.Itoa(*cfg.ListenPort))
	}
	if cfg.FirewallMark != nil {
		line("fwmark", strconv.Itoa(*cfg.FirewallMark))
	}
	if cfg.ReplacePeers {
		line("replace_peers", "true")
	}
	for _, p := range cfg.Peers {
		line("public_key", key(p.PublicKey))
		if p.Remove {
			line("remove", "true")
			continue
		}
		if p.UpdateOnly {
			line("update_only", "true")
		}
		if p.PresharedKey != nil {
			line("preshared_key", key(*p.PresharedKey))
		}
		if p.Endpoint != nil {
			line("endpoint", p.Endpoint.String())
		}
		if p.PersistentKeepaliveInterval != nil {
			line("persistent_keepalive_interval", strconv.Itoa(int(p.PersistentKeepaliveInterval.Seconds())))
		}
		if p.ReplaceAllowedIPs {
			line("replace_allowed_ips", "true")
		}
		for _, a := range p.AllowedIPs {
			line("allowed_ip", a.String())
		}
	}
	return b.String()
}

// parseUAPIGet decodes the answer of a UAPI "get" operation.
func parseUAPIGet(name, s string) (*wgtypes.Device, error) {
	d := &wgtypes.Device{Name: name, Type: wgtypes.Userspace}
	var peer *wgtypes.Peer
	sc := bufio.NewScanner(strings.NewReader(s))
	for sc.Scan() {
		ln := strings.TrimSpace(sc.Text())
		if ln == "" {
			continue
		}
		k, v, ok := strings.Cut(ln, "=")
		if !ok {
			return nil, fmt.Errorf("uapi: malformed line %q", ln)
		}
		var err error
		switch k {
		case "errno":
			if v != "0" {
				return nil, fmt.Errorf("uapi: errno=%s", v)
			}
		case "private_key":
			var key wgtypes.Key
			if key, err = hexKey(v); err == nil {
				d.PrivateKey, d.PublicKey = key, key.PublicKey()
			}
		case "listen_port":
			d.ListenPort, err = strconv.Atoi(v)
		case "fwmark":
			d.FirewallMark, err = strconv.Atoi(v)
		case "public_key":
			var key wgtypes.Key
			if key, err = hexKey(v); err == nil {
				d.Peers = append(d.Peers, wgtypes.Peer{PublicKey: key})
				peer = &d.Peers[len(d.Peers)-1]
			}
		default:
			if peer == nil {
				continue // unknown device-level key
			}
			err = parsePeerKey(peer, k, v)
		}
		if err != nil {
			return nil, fmt.Errorf("uapi: %s: %w", k, err)
		}
	}
	return d, sc.Err()
}

func parsePeerKey(p *wgtypes.Peer, k, v string) error {
	var err error
	switch k {
	case "preshared_key":
		p.PresharedKey, err = hexKey(v)
	case "protocol_version":
		p.ProtocolVersion, err = strconv.Atoi(v)
	case "endpoint":
		p.Endpoint, err = net.ResolveUDPAddr("udp", v)
	case "last_handshake_time_sec":
		var sec int64
		if sec, err = strconv.ParseInt(v, 10, 64); err == nil && sec != 0 {
			p.LastHandshakeTime = time.Unix(sec, int64(p.LastHandshakeTime.Nanosecond()))
		}
	case "last_handshake_time_nsec":
		var ns int64
		if ns, err = strconv.ParseInt(v, 10, 64); err == nil && !p.LastHandshakeTime.IsZero() {
			p.LastHandshakeTime = time.Unix(p.LastHandshakeTime.Unix(), ns)
		}
	case "tx_bytes":
		p.TransmitBytes, err = strconv.ParseInt(v, 10, 64)
	case "rx_bytes":
		p.ReceiveBytes, err = strconv.ParseInt(v, 10, 64)
	case "persistent_keepalive_interval":
		var s int
		if s, err = strconv.Atoi(v); err == nil {
			p.PersistentKeepaliveInterval = time.Duration(s) * time.Second
		}
	case "allowed_ip":
		var n *net.IPNet
		if _, n, err = net.ParseCIDR(v); err == nil {
			p.AllowedIPs = append(p.AllowedIPs, *n)
		}
	}
	return err
}

func hexKey(s string) (wgtypes.Key, error) {
	b, err := hex.DecodeString(s)
	if err != nil {
		return wgtypes.Key{}, err
	}
	return wgtypes.ParseKey(base64.StdEncoding.EncodeToString(b))
}
