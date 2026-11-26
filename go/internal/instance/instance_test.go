package instance

import (
	"strings"
	"testing"
)

func TestParse(t *testing.T) {
	for _, ok := range []string{"", "default", "work", "a", "home-2", "abcdefghijk"} {
		if _, err := Parse(ok); err != nil {
			t.Errorf("Parse(%q): %v", ok, err)
		}
	}
	for _, bad := range []string{"Work", "-a", "a-", "a_b", "abcdefghijkl", "a.b", "a b", "0", "wrn/x"} {
		if _, err := Parse(bad); err == nil {
			t.Errorf("Parse(%q) accepted", bad)
		}
	}
}

func TestDefaultKeepsHistoricNames(t *testing.T) {
	t.Setenv("WARRENER_STATE_DIR", "")
	t.Setenv("WARRENER_SOCKET", "")
	var d Instance
	got := []string{d.Interface(), d.StateDir(), d.Socket(), d.GatewayTable(), d.RouterTable(), d.Comment(), d.CredentialsFile(), d.Unit(), d.String()}
	want := []string{"wrn0", "/var/lib/warrener", "/run/warrener/wrn.sock", "warrener", "warrener_router", "warrener", "credentials.json", "wrn.service", "default"}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("default instance:\n got %v\nwant %v", got, want)
	}
}

func TestNamedInstance(t *testing.T) {
	t.Setenv("WARRENER_STATE_DIR", "")
	t.Setenv("WARRENER_SOCKET", "/somewhere/else.sock") // only for the default instance
	in, err := Parse("home-2")
	if err != nil {
		t.Fatal(err)
	}
	got := []string{in.Interface(), in.StateDir(), in.Socket(), in.GatewayTable(), in.RouterTable(), in.Comment(), in.CredentialsFile(), in.Unit()}
	want := []string{"wrn-home-2", "/var/lib/warrener-home-2", "/run/warrener-home-2/wrn.sock", "warrener_home_2", "warrener_router_home_2",
		"warrener:home-2", "credentials-home-2.json", "wrn@home-2.service"}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("named instance:\n got %v\nwant %v", got, want)
	}
	long, _ := Parse("abcdefghijk")
	if n := len(long.Interface()); n > 15 {
		t.Fatalf("interface name %q has %d chars", long.Interface(), n)
	}
	t.Setenv("WARRENER_STATE_DIR", "/data/wrn/")
	if got := in.StateDir(); got != "/data/wrn-home-2" {
		t.Fatalf("state dir with WARRENER_STATE_DIR: %s", got)
	}
}

func TestFromInterface(t *testing.T) {
	for name, want := range map[string]string{"wrn0": "default", "wrn-work": "work"} {
		in, ok := FromInterface(name)
		if !ok || in.String() != want {
			t.Errorf("FromInterface(%q) = %v %v", name, in, ok)
		}
	}
	for _, name := range []string{"wg0", "wrn1", "wrn-", "wrn-Bad", "eth0"} {
		if _, ok := FromInterface(name); ok {
			t.Errorf("FromInterface(%q) matched", name)
		}
	}
	if !IsWarrenerInterface("wrn-x") || IsWarrenerInterface("wg0") {
		t.Fatal("IsWarrenerInterface")
	}
}
