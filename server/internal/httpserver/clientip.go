package httpserver

import (
	"net"
	"net/http"
	"net/netip"
	"strings"
)

func inPrefixes(addr netip.Addr, prefixes []netip.Prefix) bool {
	for _, p := range prefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// clientIP resolves the originating client address. X-Forwarded-For is honored
// only when the direct peer is inside a trusted proxy prefix.
func clientIP(r *http.Request, trusted []netip.Prefix) string {
	if r == nil || r.RemoteAddr == "" {
		return ""
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	// Prefix.Contains never matches a zoned address.
	peer = peer.Unmap().WithZone("")
	if !inPrefixes(peer, trusted) {
		return peer.String()
	}

	var parsed []netip.Addr
	for _, v := range r.Header.Values("X-Forwarded-For") {
		for _, part := range strings.Split(v, ",") {
			part = strings.TrimSpace(part)
			addr, err := netip.ParseAddr(part)
			if err != nil {
				// Unparsable entry: mark with invalid sentinel so the walk stops there.
				parsed = append(parsed, netip.Addr{})
				continue
			}
			parsed = append(parsed, addr.Unmap())
		}
	}
	var leftmost netip.Addr
	for i := len(parsed) - 1; i >= 0; i-- {
		if !parsed[i].IsValid() {
			break
		}
		leftmost = parsed[i]
		if !inPrefixes(parsed[i], trusted) {
			return parsed[i].String()
		}
	}
	if leftmost.IsValid() {
		return leftmost.String()
	}
	return peer.String()
}

func (s *Server) remoteIP(r *http.Request) string {
	return clientIP(r, s.cfg.TrustedProxies)
}
