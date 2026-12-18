package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

func TestControlRouting(t *testing.T) {
	if newServer(t.TempDir(), "desktop").SystemDial == nil {
		t.Fatal("control connections must follow host routing")
	}
	t.Setenv("STUDIO_CONTROL_HTTPS_PROXY", "http://proxy.example:8080")
	t.Setenv("STUDIO_CONTROL_HTTP_PROXY", "")
	for _, raw := range []string{
		"https://controlplane.tailscale.com/key", "http://controlplane.tailscale.com/",
		"https://controlplane.tailscale.com.example/", "https://derp1.tailscale.com/",
		"http://127.0.0.1:8748", "https://100.88.0.2/",
	} {
		target, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		proxy, err := controlProxy(target)
		if err != nil {
			t.Fatal(err)
		}
		if raw == "https://controlplane.tailscale.com/key" {
			if proxy == nil || proxy.String() != "http://proxy.example:8080" {
				t.Fatal("missing control proxy")
			}
		} else if proxy != nil {
			t.Fatalf("unexpected proxy for %s", raw)
		}
	}
}

func TestStudioIdentity(t *testing.T) {
	p := &ipnstate.PeerStatus{ID: "stable", HostName: "unrelated", TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.80.1.2")}}
	if studioDevice(p) != nil {
		t.Fatal("unrelated tailnet device listed")
	}
	p.HostName = hostname("Mac Mini.local")
	d := studioDevice(p)
	if d == nil || d.Name != "mac-mini-local" || d.Online || d.ID != "stable" {
		t.Fatalf("unexpected device %+v", d)
	}
	p.TailscaleIPs = []netip.Addr{netip.MustParseAddr("127.0.0.1")}
	if studioDevice(p) != nil {
		t.Fatal("non-overlay IP accepted")
	}
	st := status(&ipnstate.Status{BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/test"})
	if st.Phase != "login" || st.AuthURL == "" {
		t.Fatal("missing login")
	}
}

// The two real tsnet stacks, coordination and relay all run locally. No
// production account, host VPN or public network endpoint is involved.
func TestTwoStudios(t *testing.T) {
	t.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	for _, name := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID", "TS_ID_TOKEN"} {
		t.Setenv(name, "")
	}
	control := &testcontrol.Server{
		RequireAuth: true,
		DERPMap:     integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1"),
		DNSConfig:   &tailcfg.DNSConfig{Proxied: true}, MagicDNSDomain: "studio.test", AllOnline: true,
	}
	control.HTTPTestServer = httptest.NewServer(control)
	t.Cleanup(control.HTTPTestServer.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	var unavailable atomic.Bool
	start := func(name string) node {
		backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get(bridgeHeader) != "" || r.Header.Get("X-Hermes-App-Connection") != "" {
				t.Error("private headers forwarded")
			}
			if r.Header.Get("X-Studio-Private-Network") != "1" {
				t.Error("remote request treated as local")
			}
			if r.URL.Path == "/health/ready" && r.Header.Get("Authorization") == "" {
				if unavailable.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				fmt.Fprint(w, `{"status":"ready"}`)
				return
			}
			if r.Header.Get("Authorization") != "Bearer fixture" {
				w.WriteHeader(401)
				return
			}
			if r.URL.Path == "/socket.io/" {
				c, err := websocket.Accept(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer c.CloseNow()
				c.Write(ctx, websocket.MessageText, []byte(name))
				return
			}
			fmt.Fprint(w, name)
		}))
		t.Cleanup(backend.Close)
		s := newServer(t.TempDir(), name)
		s.ControlURL = control.HTTPTestServer.URL
		t.Cleanup(func() { s.Close() })
		lc, err := s.LocalClient()
		if err != nil {
			t.Fatal(err)
		}
		n := node{ts: s, status: lc.Status, desktop: new(hostSlot)}
		server, err := n.publish(backend.Listener.Addr().(*net.TCPAddr).Port)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { server.Close() })
		for {
			st, err := n.status(ctx)
			if err != nil {
				t.Fatal(err)
			}
			snapshot := status(st)
			if snapshot.Phase == "login" && snapshot.AuthURL != "" {
				if !control.CompleteAuth(snapshot.AuthURL) {
					t.Fatal("login URL rejected by test control")
				}
				break
			}
			select {
			case <-ctx.Done():
				t.Fatalf("login timed out in phase %s", snapshot.Phase)
			case <-time.After(100 * time.Millisecond):
			}
		}
		if _, err = s.Up(ctx); err != nil {
			t.Fatal(err)
		}
		return n
	}
	a, b := start("home"), start("work")
	check := func(n node, want string) {
		t.Helper()
		var remote string
		for remote == "" {
			st, err := n.status(ctx)
			if err != nil {
				t.Fatal(err)
			}
			s := status(st)
			if len(s.Peers) == 1 && s.Peers[0].Online && s.Peers[0].Name == want {
				remote = s.Peers[0].ID
				break
			}
			select {
			case <-ctx.Done():
				t.Fatalf("discovery timed out: %+v", s)
			case <-time.After(100 * time.Millisecond):
			}
		}
		if _, err := n.open(ctx, "127.0.0.1:80"); err == nil {
			t.Fatal("arbitrary target accepted")
		}
		link, err := n.open(ctx, remote)
		if err != nil {
			t.Fatal(err)
		}
		defer link.close()
		req, _ := http.NewRequestWithContext(ctx, "GET", link.URL+"/", nil)
		fetch := func(code int) string {
			t.Helper()
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			body, _ := io.ReadAll(res.Body)
			if res.StatusCode != code {
				t.Fatalf("expected %d, got %d: %s", code, res.StatusCode, body)
			}
			return string(body)
		}
		fetch(403)
		req.Header.Set(bridgeHeader, link.Key)
		req.Header.Set("Origin", "https://unrelated.example")
		fetch(403)
		req.Header.Set("Origin", link.URL)
		req.Header.Set("X-Hermes-App-Connection", "cloud")
		fetch(401)
		req.Header.Set("Authorization", "Bearer fixture")
		if got := fetch(200); got != want {
			t.Fatalf("unexpected peer %q", got)
		}
		for _, path := range []string{"/api/desktop/shutdown", "/api/auth/private-network"} {
			req.URL.Path = path
			fetch(403)
		}
		c, _, err := websocket.Dial(ctx, strings.Replace(link.URL, "http:", "ws:", 1)+"/socket.io/", &websocket.DialOptions{HTTPHeader: req.Header})
		if err != nil {
			t.Fatal(err)
		}
		defer c.CloseNow()
		_, msg, err := c.Read(ctx)
		if err != nil || string(msg) != want {
			t.Fatalf("upgrade: %q %v", msg, err)
		}
	}
	check(a, "work")
	check(b, "home")

	t.Run("desktop WebSocket is isolated from Studio pages", func(t *testing.T) {
		st, err := a.status(ctx)
		if err != nil {
			t.Fatal(err)
		}
		snapshot := status(st)
		peer := snapshot.Peers[0]
		key := strings.Repeat("e", 64)
		host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("X-Ekko-Host") != key || r.Header.Get("X-Ekko-Device") != snapshot.Self.ID ||
				r.Header.Get("X-Ekko-Source") != snapshot.Self.IP || r.Header.Get("Authorization") != "Bearer fixture" ||
				r.Header.Get(bridgeHeader) != "" || r.Header.Get("Cookie") != "" {
				t.Error("untrusted viewer metadata")
				w.WriteHeader(403)
				return
			}
			ws, err := websocket.Accept(w, r, nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer ws.CloseNow()
			_, data, err := ws.Read(ctx)
			if err != nil || string(data) != "ready" {
				t.Error("viewer handshake")
				return
			}
			ws.Write(ctx, websocket.MessageBinary, []byte("frame"))
		}))
		defer host.Close()
		if b.setHost(1234, "") || !b.setHost(host.Listener.Addr().(*net.TCPAddr).Port, key) {
			t.Fatal("host registration")
		}
		for _, test := range []struct{ desktop, browser, allowed bool }{
			{false, false, false}, {false, true, false}, {true, true, false}, {true, false, true},
		} {
			link, err := a.openBridge(ctx, peer.ID, test.desktop)
			if err != nil {
				t.Fatal(err)
			}
			defer link.close()
			h := http.Header{}
			h.Set(bridgeHeader, link.Key)
			h.Set("Authorization", "Bearer fixture")
			h.Set("Cookie", "test=private")
			h.Set("X-Ekko-Device", "spoof")
			h.Set("X-Ekko-Host", "spoof")
			if test.browser {
				h.Set("Origin", link.URL)
			}
			ws, _, err := websocket.Dial(ctx, strings.Replace(link.URL, "http:", "ws:", 1)+desktopPath, &websocket.DialOptions{HTTPHeader: h})
			if !test.allowed {
				if err == nil {
					ws.CloseNow()
					t.Fatal("web bridge or browser admitted")
				}
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			defer ws.CloseNow()
			if err := ws.Write(ctx, websocket.MessageText, []byte("ready")); err != nil {
				t.Fatal(err)
			}
			kind, data, err := ws.Read(ctx)
			if err != nil || kind != websocket.MessageBinary || string(data) != "frame" {
				t.Fatalf("desktop frame %v %v", kind, err)
			}
		}
	})

	// Keep the control plane's Online flag unchanged while the remote
	// Studio stops serving requests, then recovers.
	refresh := func(online, unreachable bool) device {
		t.Helper()
		var out strings.Builder
		a.run(strings.NewReader(`{"id":1,"op":"status"}`), &out)
		var reply struct{ Result snapshot }
		if err := json.Unmarshal([]byte(out.String()), &reply); err != nil {
			t.Fatal(err)
		}
		s := reply.Result
		if s.Phase != "online" || len(s.Peers) != 1 || s.Peers[0].Name != "work" ||
			s.Peers[0].Online != online || s.Peers[0].Unreachable != unreachable {
			t.Fatalf("refresh: want work online=%v unreachable=%v, got %+v", online, unreachable, s)
		}
		return s.Peers[0]
	}
	refresh(true, false)
	unavailable.Store(true)
	refresh(false, true)

	// Now let control report the outage, but delay its next online update.
	st, err := a.status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, peer := range st.Peer {
		if !control.AddRawMapResponse(st.Self.PublicKey, &tailcfg.MapResponse{
			OnlineChange: map[tailcfg.NodeID]bool{peer.NodeID: false},
		}) {
			t.Fatal("could not send offline update")
		}
	}
	for {
		st, err := a.status(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if peers := status(st).Peers; len(peers) == 1 && !peers[0].Online {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	refresh(false, false)
	unavailable.Store(false)
	peer := refresh(true, false)
	link, err := a.open(ctx, peer.ID)
	if err != nil {
		t.Fatalf("recovered peer could not be opened: %v", err)
	}
	link.close()

	// A sleeping machine may never reply. A single peer timeout must not
	// fail the local node or exhaust the helper's five-second command budget.
	if err := b.ts.Close(); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	refresh(false, false)
	if elapsed := time.Since(started); elapsed >= 5*time.Second {
		t.Fatalf("disconnected peer stalled refresh for %s", elapsed)
	}
}
