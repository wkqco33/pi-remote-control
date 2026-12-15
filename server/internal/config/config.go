package config

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultAddr            = "127.0.0.1:8787"
	DefaultRingBufferSize  = 512
	DefaultMaxMessageBytes = 10 * 1024 * 1024
	DefaultRingBufferBytes = 16 << 20
	DefaultAuthTimeout     = 5 * time.Second
	DefaultPingInterval    = 25 * time.Second
	DefaultLogLevel        = "info"
)

// Config holds immutable server runtime settings.
type Config struct {
	Addr        string
	ServerToken string
	// PreviousServerTokens are still accepted during token rotation.
	PreviousServerTokens []string
	DevNoAuth            bool
	AllowedOrigins       []string
	RingBufferSize       int
	RingBufferBytes      int64
	TrustedProxies       []netip.Prefix
	MaxMessageBytes      int64
	AuthTimeout          time.Duration
	PingInterval         time.Duration
	LogLevel             string
}

// Load parses environment variables and CLI flags into a validated Config.
func Load(args []string, getenv func(string) string) (Config, error) {
	cfg := Config{
		Addr:            DefaultAddr,
		RingBufferSize:  DefaultRingBufferSize,
		RingBufferBytes: DefaultRingBufferBytes,
		MaxMessageBytes: DefaultMaxMessageBytes,
		AuthTimeout:     DefaultAuthTimeout,
		PingInterval:    DefaultPingInterval,
		LogLevel:        DefaultLogLevel,
	}

	if v := strings.TrimSpace(getenv("PI_REMOTE_ADDR")); v != "" {
		cfg.Addr = v
	}
	if v := getenv("PI_REMOTE_SERVER_TOKEN"); v != "" {
		cfg.ServerToken = strings.TrimSpace(v)
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_PREVIOUS_SERVER_TOKENS")); v != "" {
		cfg.PreviousServerTokens = splitCSV(v)
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_DEV_NO_AUTH")); v == "1" || strings.EqualFold(v, "true") {
		cfg.DevNoAuth = true
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_ALLOWED_ORIGINS")); v != "" {
		cfg.AllowedOrigins = splitCSV(v)
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_RING_BUFFER_SIZE")); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			return Config{}, fmt.Errorf("invalid PI_REMOTE_RING_BUFFER_SIZE: %w", err)
		}
		cfg.RingBufferSize = n
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_RING_BUFFER_BYTES")); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return Config{}, fmt.Errorf("invalid PI_REMOTE_RING_BUFFER_BYTES: %w", err)
		}
		cfg.RingBufferBytes = n
	}
	trustedRaw := strings.TrimSpace(getenv("PI_REMOTE_TRUSTED_PROXIES"))
	if v := strings.TrimSpace(getenv("PI_REMOTE_MAX_MESSAGE_BYTES")); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return Config{}, fmt.Errorf("invalid PI_REMOTE_MAX_MESSAGE_BYTES: %w", err)
		}
		cfg.MaxMessageBytes = n
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_AUTH_TIMEOUT")); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			return Config{}, fmt.Errorf("invalid PI_REMOTE_AUTH_TIMEOUT: %w", err)
		}
		cfg.AuthTimeout = d
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_PING_INTERVAL")); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			return Config{}, fmt.Errorf("invalid PI_REMOTE_PING_INTERVAL: %w", err)
		}
		cfg.PingInterval = d
	}
	if v := strings.TrimSpace(getenv("PI_REMOTE_LOG_LEVEL")); v != "" {
		cfg.LogLevel = strings.ToLower(v)
	}

	var originsFlag, trustedFlag, previousFlag string
	fs := flag.NewFlagSet("pi-remote-server", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&cfg.Addr, "addr", cfg.Addr, "HTTP/WebSocket listen address")
	fs.StringVar(&cfg.ServerToken, "token", cfg.ServerToken, "Shared server authentication token")
	fs.BoolVar(&cfg.DevNoAuth, "dev-no-auth", cfg.DevNoAuth, "Allow unauthenticated connections on a loopback IP (development only)")
	fs.StringVar(&previousFlag, "previous-tokens", "", "Comma-separated previous server tokens still accepted during rotation")
	fs.StringVar(&originsFlag, "allowed-origins", "", "Comma-separated allowed WebSocket origins")
	fs.IntVar(&cfg.RingBufferSize, "ring-buffer-size", cfg.RingBufferSize, "Per-session event ring buffer capacity")
	fs.Int64Var(&cfg.RingBufferBytes, "ring-buffer-bytes", cfg.RingBufferBytes, "Per-session event ring buffer byte budget")
	fs.StringVar(&trustedFlag, "trusted-proxies", "", "Comma-separated trusted reverse proxy CIDRs or IPs (enables X-Forwarded-For)")
	fs.Int64Var(&cfg.MaxMessageBytes, "max-message-bytes", cfg.MaxMessageBytes, "Maximum WebSocket message size in bytes")
	fs.DurationVar(&cfg.AuthTimeout, "auth-timeout", cfg.AuthTimeout, "Initial WebSocket authentication frame timeout")
	fs.DurationVar(&cfg.PingInterval, "ping-interval", cfg.PingInterval, "WebSocket ping interval")
	fs.StringVar(&cfg.LogLevel, "log-level", cfg.LogLevel, "Log level (debug, info, warn, error)")

	if err := fs.Parse(args); err != nil {
		return Config{}, fmt.Errorf("parse flags: %w", err)
	}
	if strings.TrimSpace(originsFlag) != "" {
		cfg.AllowedOrigins = splitCSV(originsFlag)
	}
	if strings.TrimSpace(previousFlag) != "" {
		cfg.PreviousServerTokens = splitCSV(previousFlag)
	}
	if strings.TrimSpace(trustedFlag) != "" {
		trustedRaw = trustedFlag
	}
	if trustedRaw != "" {
		prefixes, err := ParseTrustedProxies(splitCSV(trustedRaw))
		if err != nil {
			return Config{}, err
		}
		cfg.TrustedProxies = prefixes
	}

	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Validate checks invariants on Config.
func (c Config) Validate() error {
	if strings.TrimSpace(c.Addr) == "" {
		return errors.New("addr must not be empty")
	}
	if !c.DevNoAuth && strings.TrimSpace(c.ServerToken) == "" {
		return errors.New("server token is required unless --dev-no-auth / PI_REMOTE_DEV_NO_AUTH=1 is set")
	}
	if err := c.validatePreviousTokens(); err != nil {
		return err
	}
	for _, origin := range c.AllowedOrigins {
		if origin == "*" && !c.DevNoAuth {
			return errors.New("allowed-origins wildcard \"*\" requires --dev-no-auth")
		}
	}
	if c.DevNoAuth {
		host, _, err := net.SplitHostPort(c.Addr)
		if err != nil {
			return fmt.Errorf("invalid listen address: %w", err)
		}
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Unmap().IsLoopback() {
			return errors.New("dev-no-auth requires a numeric loopback listen address (127.0.0.1 or ::1)")
		}
	}
	if c.RingBufferSize < 1 {
		return errors.New("ring-buffer-size must be >= 1")
	}
	if c.RingBufferBytes < 1024 {
		return errors.New("ring-buffer-bytes must be >= 1024")
	}
	if c.MaxMessageBytes < 1024 {
		return errors.New("max-message-bytes must be >= 1024")
	}
	if c.AuthTimeout <= 0 {
		return errors.New("auth-timeout must be > 0")
	}
	if c.PingInterval <= 0 {
		return errors.New("ping-interval must be > 0")
	}
	switch strings.ToLower(strings.TrimSpace(c.LogLevel)) {
	case "", "debug", "info", "warn", "error":
	default:
		return fmt.Errorf("invalid log-level %q (must be debug, info, warn, or error)", c.LogLevel)
	}
	return nil
}

func (c Config) validatePreviousTokens() error {
	if len(c.PreviousServerTokens) == 0 {
		return nil
	}
	if strings.TrimSpace(c.ServerToken) == "" {
		return errors.New("previous server tokens require a primary server token")
	}
	seen := map[string]struct{}{c.ServerToken: {}}
	for i, t := range c.PreviousServerTokens {
		if t == c.ServerToken {
			return fmt.Errorf("previous server token #%d equals the primary server token", i+1)
		}
		if _, dup := seen[t]; dup {
			return fmt.Errorf("previous server token #%d is a duplicate", i+1)
		}
		seen[t] = struct{}{}
	}
	return nil
}

// AcceptedTokens returns the primary token followed by the previous tokens.
func (c Config) AcceptedTokens() []string {
	out := make([]string, 0, 1+len(c.PreviousServerTokens))
	out = append(out, c.ServerToken)
	return append(out, c.PreviousServerTokens...)
}

// ParseLogLevel converts Config.LogLevel into slog.Level.
func (c Config) ParseLogLevel() slog.Level {
	switch strings.ToLower(strings.TrimSpace(c.LogLevel)) {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}

func splitCSV(raw string) []string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// ParseTrustedProxies converts CIDRs or bare IPs into prefixes.
func ParseTrustedProxies(entries []string) ([]netip.Prefix, error) {
	out := make([]netip.Prefix, 0, len(entries))
	for _, e := range entries {
		if p, err := netip.ParsePrefix(e); err == nil {
			// Peers are compared unmapped, so an IPv4-mapped prefix must become IPv4.
			if p.Addr().Is4In6() {
				if p.Bits() < 96 {
					return nil, fmt.Errorf("invalid trusted proxy %q: IPv4-mapped prefix shorter than /96", e)
				}
				p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
			}
			out = append(out, p.Masked())
			continue
		}
		addr, err := netip.ParseAddr(e)
		if err != nil {
			return nil, fmt.Errorf("invalid trusted proxy %q: not a CIDR or IP", e)
		}
		addr = addr.Unmap()
		out = append(out, netip.PrefixFrom(addr, addr.BitLen()))
	}
	return out, nil
}
