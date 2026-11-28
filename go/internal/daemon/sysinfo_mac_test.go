package daemon

import "testing"

func TestMacName(t *testing.T) {
	if got := macName("macOS", "15.1", "24B83"); got != "macOS 15.1 (24B83)" {
		t.Fatal(got)
	}
	if got := macName("", "", ""); got != "macOS" {
		t.Fatal(got)
	}
}
