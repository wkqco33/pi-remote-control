package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/config"
	"github.com/wkqco33/pi-remote-control/server/internal/httpserver"
	"github.com/wkqco33/pi-remote-control/server/internal/hub"
	"github.com/wkqco33/wcli"
	"github.com/wkqco33/wcli/rich"
)

func main() {
	if err := newRootCommand().Execute(os.Args[1:]); err != nil {
		handleCLIError(err)
	}
}

func newRootCommand() *wcli.Command {
	var (
		addr            string
		token           string
		devNoAuth       bool
		origins         string
		previousTokens  string
		ringBufferSize  int
		ringBufferBytes int
		trustedProxies  string
		maxMessageBytes int
		authTimeout     time.Duration
		pingInterval    time.Duration
		logLevel        string
	)

	var rootCmd *wcli.Command
	rootCmd = &wcli.Command{
		Use:           "pi-remote-server",
		Short:         "Web/WebSocket relay server for pi-remote-control",
		Version:       "0.10.0",
		SilenceErrors: true,
		Run: func(ctx *wcli.Context) error {
			// Build effective args so env vars and explicit CLI flags share one validated path.
			var args []string
			if rootCmd.FlagsChanged("addr") {
				args = append(args, "--addr", addr)
			}
			if rootCmd.FlagsChanged("token") {
				args = append(args, "--token", token)
			}
			if rootCmd.FlagsChanged("dev-no-auth") {
				args = append(args, "--dev-no-auth="+strconv.FormatBool(devNoAuth))
			}
			if rootCmd.FlagsChanged("previous-tokens") {
				args = append(args, "--previous-tokens", previousTokens)
			}
			if rootCmd.FlagsChanged("allowed-origins") {
				args = append(args, "--allowed-origins", origins)
			}
			if rootCmd.FlagsChanged("ring-buffer-size") {
				args = append(args, "--ring-buffer-size", strconv.Itoa(ringBufferSize))
			}
			if rootCmd.FlagsChanged("ring-buffer-bytes") {
				args = append(args, "--ring-buffer-bytes", strconv.Itoa(ringBufferBytes))
			}
			if rootCmd.FlagsChanged("trusted-proxies") {
				args = append(args, "--trusted-proxies", trustedProxies)
			}
			if rootCmd.FlagsChanged("max-message-bytes") {
				args = append(args, "--max-message-bytes", strconv.Itoa(maxMessageBytes))
			}
			if rootCmd.FlagsChanged("auth-timeout") {
				args = append(args, "--auth-timeout", authTimeout.String())
			}
			if rootCmd.FlagsChanged("ping-interval") {
				args = append(args, "--ping-interval", pingInterval.String())
			}
			if rootCmd.FlagsChanged("log-level") {
				args = append(args, "--log-level", logLevel)
			}

			cfg, err := config.Load(args, os.Getenv)
			if err != nil {
				return &wcli.ValidationError{FlagName: "config", Err: err}
			}
			return runServer(cfg)
		},
	}

	flags := rootCmd.Flags()
	flags.StringVar(&addr, "addr", "a", config.DefaultAddr, "HTTP/WebSocket listen address")
	flags.StringVar(&token, "token", "t", "", "Shared server authentication token")
	flags.BoolVar(&devNoAuth, "dev-no-auth", "", false, "Allow unauthenticated connections on a loopback IP (development only)")
	flags.StringVar(&previousTokens, "previous-tokens", "", "", "Comma-separated previous server tokens still accepted during rotation")
	flags.StringVar(&origins, "allowed-origins", "", "", "Comma-separated allowed WebSocket origins")
	flags.IntVar(&ringBufferSize, "ring-buffer-size", "", config.DefaultRingBufferSize, "Per-session event ring buffer capacity")
	flags.IntVar(&ringBufferBytes, "ring-buffer-bytes", "", int(config.DefaultRingBufferBytes), "Per-session event ring buffer byte budget")
	flags.StringVar(&trustedProxies, "trusted-proxies", "", "", "Comma-separated trusted reverse proxy CIDRs or IPs (enables X-Forwarded-For)")
	flags.IntVar(&maxMessageBytes, "max-message-bytes", "", int(config.DefaultMaxMessageBytes), "Maximum WebSocket message size in bytes")
	flags.DurationVar(&authTimeout, "auth-timeout", "", config.DefaultAuthTimeout, "Initial WebSocket authentication frame timeout")
	flags.DurationVar(&pingInterval, "ping-interval", "", config.DefaultPingInterval, "WebSocket ping interval")
	flags.StringVar(&logLevel, "log-level", "l", config.DefaultLogLevel, "Log level (debug, info, warn, error)")

	rootCmd.AddCommand(newTokenCommand(), newHealthCommand(), wcli.NewCompletionCommand(rootCmd))
	return rootCmd
}

func outWriter(cmd *wcli.Command) io.Writer {
	if cmd != nil && cmd.OutWriter != nil {
		return cmd.OutWriter
	}
	return os.Stdout
}

func runServer(cfg config.Config) error {
	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{
		Level: cfg.ParseLogLevel(),
	}))

	h := hub.New(cfg.RingBufferSize, cfg.RingBufferBytes)
	srv := httpserver.New(cfg, h, logger)

	httpSrv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		logger.Info("pi-remote-server listening", "addr", cfg.Addr, "devNoAuth", cfg.DevNoAuth, "logLevel", cfg.LogLevel, "previousTokens", len(cfg.PreviousServerTokens))
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		if err != nil {
			logger.Error("server exited with error", "error", err.Error())
			return err
		}
		return nil
	case <-ctx.Done():
	}

	logger.Info("shutting down pi-remote-server")
	srv.BeginShutdown()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		logger.Error("graceful shutdown failed", "error", err.Error())
		return err
	}
	return nil
}

func newTokenCommand() *wcli.Command {
	var numBytes int
	var cmd *wcli.Command
	cmd = &wcli.Command{
		Use:   "token",
		Short: "Generate a random hex server token",
		Run: func(ctx *wcli.Context) error {
			if numBytes < 16 || numBytes > 128 {
				return &wcli.ValidationError{
					FlagName: "bytes",
					Err:      errors.New("bytes must be between 16 and 128"),
				}
			}
			buf := make([]byte, numBytes)
			if _, err := rand.Read(buf); err != nil {
				return fmt.Errorf("generate random bytes: %w", err)
			}
			fmt.Fprintln(outWriter(cmd), hex.EncodeToString(buf))
			return nil
		},
	}
	cmd.Flags().IntVar(&numBytes, "bytes", "b", 32, "Number of random bytes (16-128)")
	return cmd
}

func newHealthCommand() *wcli.Command {
	var (
		addr    string
		jsonOut bool
		timeout time.Duration
	)
	var cmd *wcli.Command
	cmd = &wcli.Command{
		Use:   "health",
		Short: "Check health and metrics of a running pi-remote-server",
		Run: func(ctx *wcli.Context) error {
			target := strings.TrimSpace(addr)
			if target == "" {
				target = strings.TrimSpace(os.Getenv("PI_REMOTE_ADDR"))
			}
			if target == "" {
				target = config.DefaultAddr
			}
			host, port, err := net.SplitHostPort(target)
			if err == nil && (host == "" || host == "0.0.0.0" || host == "::") {
				target = net.JoinHostPort("127.0.0.1", port)
			}
			url := "http://" + target + "/healthz"

			client := &http.Client{Timeout: timeout}
			resp, err := client.Get(url)
			if err != nil {
				return fmt.Errorf("request %s: %w", url, err)
			}
			defer resp.Body.Close()

			var body map[string]any
			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
				return fmt.Errorf("decode response: %w", err)
			}
			if resp.StatusCode != http.StatusOK {
				return fmt.Errorf("server returned HTTP %d", resp.StatusCode)
			}
			w := outWriter(cmd)
			if jsonOut {
				enc := json.NewEncoder(w)
				enc.SetIndent("", "  ")
				return enc.Encode(body)
			}
			rich.Fprintln(w, "[green]ok[/green] %s sessions=%v clients=%v uptime=%vs", url, body["sessions"], body["clients"], body["uptimeSec"])
			return nil
		},
	}
	cmd.Flags().StringVar(&addr, "addr", "a", "", "Target server host:port (defaults to PI_REMOTE_ADDR or 127.0.0.1:8787)")
	cmd.Flags().BoolVar(&jsonOut, "json", "", false, "Print raw JSON response")
	cmd.Flags().DurationVar(&timeout, "timeout", "", 3*time.Second, "HTTP request timeout")
	return cmd
}

func handleCLIError(err error) {
	var flagErr *wcli.FlagError
	var valErr *wcli.ValidationError
	var cmdErr *wcli.CommandError

	switch {
	case errors.As(err, &flagErr):
		rich.Fprintln(os.Stderr, "[red]flag error[/red] --%s: %v", flagErr.FlagName, flagErr.Err)
		os.Exit(2)
	case errors.As(err, &valErr):
		rich.Fprintln(os.Stderr, "[red]configuration error[/red]: %v", valErr.Err)
		os.Exit(2)
	case errors.As(err, &cmdErr):
		rich.Fprintln(os.Stderr, "[red]command error[/red] (%s): %v", cmdErr.CommandName, cmdErr.Err)
		os.Exit(1)
	default:
		rich.Fprintln(os.Stderr, "[red]error[/red]: %v", err)
		os.Exit(1)
	}
}
