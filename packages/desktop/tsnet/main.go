// Studio's private network lives in this process. Only the parent desktop
// controls it, over stdin/stdout. Closing the pipe also ends the node.
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/tsaddr"
	"tailscale.com/net/tshttpproxy"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

const (
	prefix       = "ekko-studio-"
	servicePort  = "8748"
	bridgeHeader = "X-Ekko-Window"
)

type device struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	IP          string `json:"ip"`
	Online      bool   `json:"online"`
	Unreachable bool   `json:"unreachable,omitempty"`
	expired     bool
}

type snapshot struct {
	Phase   string   `json:"phase"`
	AuthURL string   `json:"authURL,omitempty"`
	Network string   `json:"network,omitempty"`
	Self    *device  `json:"self,omitempty"`
	Peers   []device `json:"peers"`
}

func hostname(name string) string {
	s := regexp.MustCompile("[^a-z0-9]+").ReplaceAllString(strings.ToLower(name), "-")
	s = strings.Trim(s[:min(len(s), 50)], "-")
	if s == "" {
		s = rand.Text()[:8]
	}
	return prefix + strings.ToLower(s)
}

func studioDevice(peer *ipnstate.PeerStatus) *device {
	if peer == nil || peer.ID == "" || !strings.HasPrefix(peer.HostName, prefix) {
		return nil
	}
	for _, addr := range peer.TailscaleIPs {
		if !tsaddr.IsTailscaleIP(addr) {
			continue
		}
		name := strings.TrimPrefix(peer.HostName, prefix)
		if dns, _, ok := strings.Cut(peer.DNSName, "."); ok && strings.HasPrefix(dns, prefix) {
			name = strings.TrimPrefix(dns, prefix)
		}
		return &device{
			ID: string(peer.ID), Name: name, IP: addr.String(),
			Online: peer.Online && !peer.Expired, expired: peer.Expired,
		}
	}
	return nil
}

func status(st *ipnstate.Status) snapshot {
	s := snapshot{Phase: "starting", Peers: []device{}}
	switch st.BackendState {
	case "NeedsLogin":
		s.Phase, s.AuthURL = "login", st.AuthURL
	case "NeedsMachineAuth":
		s.Phase = "approval"
	case "Stopped":
		s.Phase = "failed"
	case "Running":
		s.Self = studioDevice(st.Self)
		if s.Self == nil {
			return s
		}
		s.Phase = "online"
		if st.CurrentTailnet != nil {
			s.Network = st.CurrentTailnet.Name
		}
		for _, p := range st.Peer {
			if p == nil || !p.InNetworkMap {
				continue
			}
			if d := studioDevice(p); d != nil && d.ID != s.Self.ID {
				s.Peers = append(s.Peers, *d)
			}
		}
		sort.Slice(s.Peers, func(i, j int) bool { return s.Peers[i].ID < s.Peers[j].ID })
	}
	return s
}

type node struct {
	ts      *tsnet.Server
	desktop *hostSlot
	status  func(context.Context) (*ipnstate.Status, error)
}

// PeerStatus.Online describes the control connection. Check the same Studio
// readiness endpoint as the desktop before advertising a usable window.
func (n node) ready(ctx context.Context, peer device) bool {
	target := net.JoinHostPort(peer.IP, servicePort)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+target+"/health/ready", nil)
	if err != nil {
		return false
	}
	// A single round trip, with no redirects, system proxy or reused sockets.
	// Transport normally detaches its dial context from the request deadline.
	tr := &http.Transport{
		DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 8192,
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			return n.ts.Dial(ctx, "tcp", target)
		},
	}
	resp, err := tr.RoundTrip(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	var body struct{ Status string }
	return resp.StatusCode == http.StatusOK &&
		json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&body) == nil && body.Status == "ready"
}

func (n node) refresh(ctx context.Context, st *ipnstate.Status, onlyPeer string) snapshot {
	s := status(st)
	if len(s.Peers) == 0 {
		return s
	}
	// Bound the whole refresh, including when several machines are asleep.
	// Prioritize reported-online peers and keep the original display order.
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	jobs := make(chan *device, len(s.Peers))
	for _, online := range []bool{true, false} {
		for i := range s.Peers {
			p := &s.Peers[i]
			if p.Online == online && !p.expired && (onlyPeer == "" || onlyPeer == p.ID) {
				jobs <- p
			}
		}
	}
	close(jobs)
	var wg sync.WaitGroup
	for range min(8, len(jobs)) {
		wg.Go(func() {
			for p := range jobs {
				if ctx.Err() != nil {
					return
				}
				check, stop := context.WithTimeout(ctx, 2*time.Second)
				ready := n.ready(check, *p)
				stop()
				p.Unreachable = p.Online && !ready
				p.Online = ready
			}
		})
	}
	wg.Wait()
	return s
}

func (n node) peerAddress(ctx context.Context, id string) (string, error) {
	st, err := n.status(ctx)
	if err != nil {
		return "", err
	}
	for _, p := range status(st).Peers {
		if p.ID == id && !p.expired && (p.Online || n.ready(ctx, p)) {
			return net.JoinHostPort(p.IP, servicePort), nil
		}
	}
	return "", errors.New("studio peer unavailable")
}

// A fixed target at each end. Forward HTTP and WebSocket upgrades with the
// original Host (Studio checks the browser Origin on WebSocket connections).
func proxy(target string, transport *http.Transport, inbound bool) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Transport: transport,
		ErrorLog:  log.New(io.Discard, "", 0),
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Scheme, p.Out.URL.Host = "http", target
			p.Out.Host = p.In.Host
			p.Out.Header.Del(bridgeHeader)
			p.Out.Header.Del("X-Hermes-App-Connection")
			p.Out.Header.Del("X-Studio-Agent-Login")
			p.Out.Header.Del("X-Real-IP")
			if inbound {
				// Mark the hop after stripping connection-specific headers. A loopback
				// proxy must not grant a remote browser local-only privileges.
				p.Out.Header.Set("X-Studio-Private-Network", "1")
			}
		},
	}
}

func serve(ln net.Listener, handler http.Handler) *http.Server {
	s := &http.Server{Handler: handler, ReadHeaderTimeout: 15 * time.Second, IdleTimeout: 90 * time.Second}
	go s.Serve(ln)
	return s
}

func (n node) publish(port int) (*http.Server, error) {
	ln, err := n.ts.Listen("tcp", ":"+servicePort)
	if err != nil {
		return nil, err
	}
	target := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	handler := proxy(target, &http.Transport{IdleConnTimeout: 60 * time.Second}, true)
	return serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.ToLower(r.URL.Path)
		if path == desktopPath {
			n.share(w, r)
			return
		}
		if r.Method == http.MethodConnect || strings.HasPrefix(path, "/api/desktop/") ||
			strings.HasPrefix(path, "/api/auth/private-network") {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		handler.ServeHTTP(w, r)
	})), nil
}

type bridge struct {
	URL       string `json:"url"`
	Key       string `json:"key"`
	server    *http.Server
	transport *http.Transport
}

func (b *bridge) close() {
	b.server.Close()
	b.transport.CloseIdleConnections()
}

// Each remote window gets its own temporary loopback origin. Its random
// capability is installed by Electron and never sent across the tailnet.
func (n node) open(ctx context.Context, id string) (*bridge, error) {
	return n.openBridge(ctx, id, false)
}

func (n node) openBridge(ctx context.Context, id string, desktop bool) (*bridge, error) {
	target, err := n.peerAddress(ctx, id)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	host := ln.Addr().String()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		ln.Close()
		return nil, err
	}
	b := &bridge{URL: "http://" + host, Key: hex.EncodeToString(key)}
	b.transport = &http.Transport{
		IdleConnTimeout: 60 * time.Second,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
			defer cancel()
			// Resolve from current membership for every new connection. Never
			// dial an address supplied by the renderer or a stale reassigned IP.
			addr, err := n.peerAddress(ctx, id)
			if err != nil || addr != target {
				return nil, errors.New("studio peer changed")
			}
			return n.ts.Dial(ctx, "tcp", addr)
		},
	}
	handler := proxy(target, b.transport, false)
	b.server = serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if (strings.EqualFold(r.URL.Path, desktopPath) != desktop) || (desktop && (r.Header.Get("Origin") != "" || !isUpgrade(r))) || r.Host != host || r.Method == http.MethodConnect || r.URL.IsAbs() ||
			subtle.ConstantTimeCompare([]byte(r.Header.Get(bridgeHeader)), []byte(b.Key)) != 1 ||
			(r.Header.Get("Origin") != "" && r.Header.Get("Origin") != b.URL) {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	return b, nil
}

type command struct {
	ID   int    `json:"id"`
	Op   string `json:"op"`
	Peer string `json:"peer"`
	Port int    `json:"port"`
	Key  string `json:"key"`
}

func (n node) run(in io.Reader, out io.Writer) {
	bridges := map[string]*bridge{}
	var control *bridge
	defer func() {
		if control != nil {
			control.close()
		}
	}()
	defer func() {
		for _, b := range bridges {
			b.close()
		}
	}()
	scanner, encoder := bufio.NewScanner(in), json.NewEncoder(out)
	for scanner.Scan() {
		var req command
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		var result any
		switch req.Op {
		case "host":
			result = n.setHost(req.Port, req.Key)
		case "view", "endView":
			if control != nil {
				control.close()
				control = nil
			}
			if req.Op == "view" {
				if b, err := n.openBridge(ctx, req.Peer, true); err == nil {
					control = b
					result = b
				}
			} else {
				result = true
			}
		case "status":
			if st, err := n.status(ctx); err == nil {
				result = n.refresh(ctx, st, req.Peer)
			}
		case "open":
			if b := bridges[req.Peer]; b != nil {
				result = b
			} else if b, err := n.open(ctx, req.Peer); err == nil {
				bridges[req.Peer] = b
				result = b
			}
		case "close":
			if b := bridges[req.Peer]; b != nil {
				b.close()
				delete(bridges, req.Peer)
			}
			result = true
		}
		cancel()
		if encoder.Encode(map[string]any{"id": req.ID, "result": result}) != nil {
			return
		}
	}
}

// This userspace node installs no host routes. Let the OS choose the interface
// for control connections, including split routes installed by a VPN or TUN.
// WireGuard, DERP and peer connections stay on the native tsnet paths.
func newServer(dir, name string) *tsnet.Server {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	return &tsnet.Server{
		Dir: dir, Hostname: hostname(name), UserLogf: logger.Discard,
		SystemDial: dialer.DialContext,
	}
}

// A proxy resolved for one destination (e.g. by a PAC file) must not be
// applied to other hosts, the local Studio or tailnet peers.
func controlProxy(target *url.URL) (*url.URL, error) {
	if target.Hostname() != "controlplane.tailscale.com" ||
		(target.Scheme != "http" && target.Scheme != "https") {
		return nil, nil
	}
	raw := os.Getenv("STUDIO_CONTROL_" + strings.ToUpper(target.Scheme) + "_PROXY")
	if raw == "" {
		return nil, nil
	}
	return url.Parse(raw)
}

func main() {
	if len(os.Args) != 3 {
		os.Exit(2)
	}
	port, err := strconv.Atoi(os.Args[2])
	if err != nil || port <= 0 || port > 65535 || os.MkdirAll(os.Args[1], 0700) != nil {
		os.Exit(2)
	}
	name, _ := os.Hostname()
	if err := tshttpproxy.SetProxyFunc(controlProxy); err != nil {
		os.Exit(1)
	}
	s := newServer(os.Args[1], name)
	lc, err := s.LocalClient()
	if err != nil {
		os.Exit(1)
	}
	defer s.Close()
	n := node{ts: s, status: lc.Status, desktop: new(hostSlot)}
	server, err := n.publish(port)
	if err != nil {
		return
	}
	defer server.Close()
	n.run(os.Stdin, os.Stdout)
}
