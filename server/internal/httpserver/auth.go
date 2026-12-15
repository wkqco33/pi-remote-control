package httpserver

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	browserAuthCookie = "pi_remote_browser"
	browserAuthPath   = "/ws/client"
	browserAuthTTL    = 30 * 24 * time.Hour
)

// tokenMatchesAny reports whether provided equals any non-empty token. tokens[0]
// is the primary token. Every candidate is compared so timing does not reveal
// which one matched.
func tokenMatchesAny(tokens []string, provided string, devNoAuth bool) bool {
	if len(tokens) == 0 || (devNoAuth && tokens[0] == "") {
		return devNoAuth
	}
	if provided == "" {
		return false
	}
	match := 0
	for _, t := range tokens {
		if t == "" {
			continue
		}
		match |= subtle.ConstantTimeCompare([]byte(t), []byte(provided))
	}
	return match == 1
}

// matchedToken returns the token that equals provided, or "" when none does.
// Every candidate is compared so timing does not reveal which one matched.
func matchedToken(tokens []string, provided string) string {
	if provided == "" {
		return ""
	}
	idx := -1
	for i, t := range tokens {
		if t == "" {
			continue
		}
		eq := subtle.ConstantTimeCompare([]byte(t), []byte(provided))
		idx = subtle.ConstantTimeSelect(eq, i, idx)
	}
	if idx < 0 {
		return ""
	}
	return tokens[idx]
}

func extractBearerToken(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) < 7 {
		return ""
	}
	if !strings.EqualFold(auth[:7], "Bearer ") {
		return ""
	}
	return strings.TrimSpace(auth[7:])
}

func browserOrigin(r *http.Request) string {
	origin, err := url.Parse(r.Header.Get("Origin"))
	if err != nil || origin.User != nil || origin.Path != "" || origin.RawQuery != "" ||
		origin.ForceQuery || origin.Fragment != "" || !strings.EqualFold(origin.Host, r.Host) {
		return ""
	}
	if origin.Scheme != "https" && (origin.Scheme != "http" || r.TLS != nil) {
		return ""
	}
	if origin.Scheme == "http" {
		host := origin.Hostname()
		if !strings.EqualFold(host, "localhost") && !net.ParseIP(host).IsLoopback() {
			return ""
		}
	}
	// Preserve the public Host at a reverse proxy so a matching HTTPS origin
	// identifies the browser-facing scheme even when upstream traffic uses HTTP.
	return origin.Scheme + "://" + strings.ToLower(origin.Host)
}

func browserAuthMAC(serverToken, origin, claims string) []byte {
	mac := hmac.New(sha256.New, []byte(serverToken))
	mac.Write([]byte("pi-remote browser auth v1\n" + origin + "\n" + claims))
	return mac.Sum(nil)
}

func newBrowserAuthValue(serverToken, origin string, expires time.Time) string {
	claims := strconv.FormatInt(expires.Unix(), 10) + "." + rand.Text()
	signature := base64.RawURLEncoding.EncodeToString(browserAuthMAC(serverToken, origin, claims))
	return claims + "." + signature
}

// verifyBrowserAuth returns the authenticated cookie value, its expiration and
// the token that signed it. The primary token is tried first, then each previous one.
func verifyBrowserAuth(r *http.Request, tokens []string, now time.Time) (string, time.Time, string) {
	origin := browserOrigin(r)
	if origin == "" {
		return "", time.Time{}, ""
	}
	cookie, err := r.Cookie(browserAuthCookie)
	if err != nil {
		return "", time.Time{}, ""
	}
	end := strings.LastIndexByte(cookie.Value, '.')
	if end < 0 {
		return "", time.Time{}, ""
	}
	claims, signature := cookie.Value[:end], cookie.Value[end+1:]
	expiresAt, _, ok := strings.Cut(claims, ".")
	if !ok {
		return "", time.Time{}, ""
	}
	unix, err := strconv.ParseInt(expiresAt, 10, 64)
	if err != nil || unix <= now.Unix() {
		return "", time.Time{}, ""
	}
	decoded, err := base64.RawURLEncoding.DecodeString(signature)
	if err != nil {
		return "", time.Time{}, ""
	}
	for _, token := range tokens {
		if token != "" && hmac.Equal(decoded, browserAuthMAC(token, origin, claims)) {
			return cookie.Value, time.Unix(unix, 0), token
		}
	}
	return "", time.Time{}, ""
}

func browserClientID(serverToken, cookie, tabID string) string {
	mac := hmac.New(sha256.New, []byte(serverToken))
	mac.Write([]byte("pi-remote browser identity v1\n" + cookie + "\n" + tabID))
	return "browser-" + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (s *Server) handleBrowserAuth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost && r.Method != http.MethodDelete {
		w.Header().Set("Allow", "POST, DELETE")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ip := s.remoteIP(r)
	origin := browserOrigin(r)
	if origin == "" {
		s.logger.Warn("browser auth origin rejected", "remoteAddr", ip, "origin", r.Header.Get("Origin"), "host", r.Host)
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	cookie := http.Cookie{
		Name:     browserAuthCookie,
		Path:     browserAuthPath,
		HttpOnly: true,
		Secure:   strings.HasPrefix(origin, "https://"),
		SameSite: http.SameSiteStrictMode,
	}
	if r.Method == http.MethodDelete {
		cookie.MaxAge = -1
		cookie.Expires = time.Unix(0, 0)
		http.SetCookie(w, &cookie)
		s.logger.Info("browser signed out", "remoteAddr", ip, "origin", origin)
	} else {
		if !s.limiter.allow(rateLimitKey(ip, "browser-auth")) {
			s.rateLimited.Add(1)
			s.logger.Warn("browser auth rate limited", "remoteAddr", ip, "origin", origin)
			w.Header().Set("Retry-After", "60")
			http.Error(w, "too many authentication attempts", http.StatusTooManyRequests)
			return
		}
		if !tokenMatchesAny(s.tokens(), extractBearerToken(r), s.cfg.DevNoAuth) {
			s.authFailures.Add(1)
			s.limiter.recordFailure(rateLimitKey(ip, "browser-auth"))
			s.logger.Warn("browser auth failed", "remoteAddr", ip, "origin", origin)
			http.Error(w, "invalid server token", http.StatusUnauthorized)
			return
		}
		s.limiter.reset(rateLimitKey(ip, "browser-auth"))
		// Sign with the token the browser presented, so dropping a previous token
		// also invalidates the cookies it issued.
		if signer := matchedToken(s.tokens(), extractBearerToken(r)); signer != "" {
			cookie.MaxAge = int(browserAuthTTL / time.Second)
			cookie.Expires = time.Now().Add(browserAuthTTL)
			cookie.Value = newBrowserAuthValue(signer, origin, cookie.Expires)
			http.SetCookie(w, &cookie)
		}
		s.logger.Info("browser signed in", "remoteAddr", ip, "origin", origin)
	}
	w.WriteHeader(http.StatusNoContent)
}
