package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Reserved on the tailnet listener only. Never forward desktop control to the
// Web UI or through a remote browser's window bridge.
const desktopPath = "/_ekko/desktop/v1"

type desktopHost struct {
	port int
	key  string
}

type hostSlot = atomic.Pointer[desktopHost]

func (n node) setHost(port int, key string) bool {
	if n.desktop == nil || port < 1 || port > 65535 || !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(key) {
		return false
	}
	n.desktop.Store(&desktopHost{port, key})
	return true
}

func (n node) source(ctx context.Context, remote string) (device, error) {
	addr, err := netip.ParseAddrPort(remote)
	if err == nil {
		st, err := n.status(ctx)
		if err == nil && st.BackendState == "Running" {
			for _, p := range st.Peer {
				d := studioDevice(p)
				if d == nil || !p.InNetworkMap || d.expired {
					continue
				}
				for _, ip := range p.TailscaleIPs {
					if ip == addr.Addr().Unmap() {
						return *d, nil
					}
				}
			}
		}
	}
	return device{}, errors.New("unknown desktop peer")
}

func (n node) share(w http.ResponseWriter, r *http.Request) {
	if n.desktop == nil || n.desktop.Load() == nil || r.Method != http.MethodGet ||
		r.Header.Get("Origin") != "" || r.URL.RawQuery != "" || !isUpgrade(r) {
		http.Error(w, "Unavailable", http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	peer, err := n.source(ctx, r.RemoteAddr)
	if err != nil {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	host := n.desktop.Load()
	target := net.JoinHostPort("127.0.0.1", strconv.Itoa(host.port))
	// Allowlist handshake headers. Identity comes from the encrypted transport.
	proxy := &httputil.ReverseProxy{
		Transport: &http.Transport{DisableKeepAlives: true, ResponseHeaderTimeout: 10 * time.Second},
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Scheme, p.Out.URL.Host, p.Out.Host = "http", target, target
			p.Out.Header = make(http.Header)
			for _, k := range []string{"Authorization", "Sec-WebSocket-Key", "Sec-WebSocket-Version"} {
				p.Out.Header.Set(k, p.In.Header.Get(k))
			}
			p.Out.Header.Set("Connection", "Upgrade")
			p.Out.Header.Set("Upgrade", "websocket")
			p.Out.Header.Set("X-Ekko-Host", host.key)
			p.Out.Header.Set("X-Ekko-Source", peer.IP)
			p.Out.Header.Set("X-Ekko-Device", peer.ID)
			p.Out.Header.Set("X-Ekko-Name", peer.Name)
		},
	}
	proxy.ServeHTTP(w, r)
}

func isUpgrade(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket") &&
		r.Header.Get("Sec-WebSocket-Key") != "" && strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ")
}
