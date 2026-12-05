package httpserver

import (
	"net/http"
	"net/netip"
	"testing"
)

func TestClientIP(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("192.0.2.1/32"), netip.MustParsePrefix("fe80::/64")}
	tests := []struct {
		name   string
		remote string
		xff    []string
		want   string
	}{
		{"untrusted peer ignores xff", "203.0.113.5:1234", []string{"1.2.3.4"}, "203.0.113.5"},
		{"trusted peer single xff", "10.0.0.1:80", []string{"198.51.100.7"}, "198.51.100.7"},
		{"multi-hop", "10.0.0.1:80", []string{"198.51.100.7, 10.0.0.2"}, "198.51.100.7"},
		{"spoofed leftmost ignored", "10.0.0.1:80", []string{"1.1.1.1, 198.51.100.7, 10.0.0.2"}, "198.51.100.7"},
		{"multiple header lines", "10.0.0.1:80", []string{"1.1.1.1", "198.51.100.7, 10.0.0.2"}, "198.51.100.7"},
		{"invalid entry stops walk", "10.0.0.1:80", []string{"1.1.1.1, garbage, 10.0.0.2"}, "10.0.0.2"},
		{"invalid rightmost", "10.0.0.1:80", []string{"1.1.1.1, garbage"}, "10.0.0.1"},
		{"all trusted returns leftmost", "10.0.0.1:80", []string{"10.1.1.1, 10.2.2.2"}, "10.1.1.1"},
		{"no xff returns peer", "10.0.0.1:80", nil, "10.0.0.1"},
		{"ipv4-mapped peer", "[::ffff:10.0.0.1]:80", []string{"198.51.100.7"}, "198.51.100.7"},
		{"zoned ipv6 peer", "[fe80::1%eth0]:80", []string{"198.51.100.7"}, "198.51.100.7"},
		{"ipv6 client", "10.0.0.1:80", []string{"2001:db8::1"}, "2001:db8::1"},
		{"unparsable remote addr", "weird", []string{"1.1.1.1"}, "weird"},
		{"empty trusted list", "10.0.0.1:80", []string{"1.1.1.1"}, "10.0.0.1"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			r := &http.Request{RemoteAddr: tc.remote, Header: http.Header{}}
			for _, v := range tc.xff {
				r.Header.Add("X-Forwarded-For", v)
			}
			tr := trusted
			if tc.name == "empty trusted list" {
				tr = nil
			}
			if got := clientIP(r, tr); got != tc.want {
				t.Fatalf("got %q want %q", got, tc.want)
			}
		})
	}
}
