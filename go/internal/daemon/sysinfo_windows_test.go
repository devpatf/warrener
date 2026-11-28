//go:build windows

package daemon

import "testing"

func TestWindowsName(t *testing.T) {
	for _, c := range []struct{ product, display, build, want string }{
		{"Windows 10 Pro", "24H2", "26100", "Windows 11 Pro 24H2 (26100)"},
		{"Windows 10 Enterprise", "22H2", "19045", "Windows 10 Enterprise 22H2 (19045)"},
		{"", "", "", "Windows"},
	} {
		if got := windowsName(c.product, c.display, c.build); got != c.want {
			t.Errorf("windowsName(%q, %q, %q) = %q, want %q", c.product, c.display, c.build, got, c.want)
		}
	}
	if h, os := sysInfo(); h == "" || os == "" {
		t.Errorf("sysInfo() = %q, %q", h, os)
	}
}
