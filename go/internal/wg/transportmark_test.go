package wg

import "testing"

func TestTransportMarkingOnlyWhileOn(t *testing.T) {
	transportMarkWant.Store(0x57527fc2)
	defer transportMarkWant.Store(0)
	if transportMark.Load() != 0 {
		t.Fatal("connections are marked before a full tunnel is on")
	}
	SetTransportMarking(true)
	if got := transportMark.Load(); got != 0x57527fc2 {
		t.Fatalf("mark while routing all traffic = %#x", got)
	}
	SetTransportMarking(false)
	if transportMark.Load() != 0 {
		t.Fatal("connections still marked after the full tunnel went off")
	}
}

func TestFullTunnelMarkAvoidsCommonBits(t *testing.T) {
	for _, iface := range []string{"wrn0", "wrn-work", "wrn-home", "wrn-a", "wrn-b"} {
		if m := FullTunnelMark(iface); m&0xf800 != 0 || m&0xffff0000 != 0x57520000 {
			t.Errorf("%s: mark %#x", iface, m)
		}
	}
	t.Setenv("WARRENER_FWMARK", "0x1234")
	if m := FullTunnelMark("wrn0"); m != 0x1234 {
		t.Errorf("override: %#x", m)
	}
}
