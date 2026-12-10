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
