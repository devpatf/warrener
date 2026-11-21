package netmap

import (
	"encoding/json"
	"testing"
	"time"
)

func TestCanonicalHashStable(t *testing.T) {
	a, _ := CanonicalHash([]byte(`{"b": 1, "a": {"y": [1, 2], "x": null}}`))
	b, _ := CanonicalHash([]byte(`{"a":{"x":null,"y":[1,2]},"b":1}`))
	if a != b || len(a) != 64 {
		t.Errorf("%s != %s", a, b)
	}
}

func TestLoadFile(t *testing.T) {
	env, err := LoadFile([]byte(`{"interface":{"name":"wrn0"}}`), KindGateway)
	if err != nil || env.Kind != KindGateway || env.Revision != 1 || env.Hash == "" {
		t.Fatalf("bare: %+v %v", env, err)
	}
	env, err = LoadFile([]byte(`{"revision":9,"kind":"peer","map":{"peer":{"id":"x"}}}`), KindGateway)
	if err != nil || env.Kind != KindPeer || env.Revision != 9 || env.Hash == "" {
		t.Fatalf("envelope: %+v %v", env, err)
	}
	var pm PeerMap
	if err := json.Unmarshal(env.Map, &pm); err != nil || pm.Peer.ID != "x" || pm.InterfaceName() != "wrn0" {
		t.Errorf("map: %+v %v", pm, err)
	}
}

func TestActivePeers(t *testing.T) {
	now := time.Now()
	past, future := now.Add(-time.Second), now.Add(time.Hour)
	m := GatewayMap{Peers: []GatewayPeerCfg{{Name: "a"}, {Name: "b", ExpiresAt: &past}, {Name: "c", ExpiresAt: &future}}}
	act := m.ActivePeers(now)
	if len(act) != 2 || act[0].Name != "a" || act[1].Name != "c" {
		t.Errorf("active = %+v", act)
	}
	if next, ok := m.NextExpiry(now); !ok || !next.Equal(future) {
		t.Errorf("next = %v %v", next, ok)
	}
}

func TestParsePrefix(t *testing.T) {
	p, err := ParsePrefix("100.64.2.10")
	if err != nil || p.String() != "100.64.2.10/32" {
		t.Errorf("%v %v", p, err)
	}
	if _, err := ParsePrefix("nope"); err == nil {
		t.Error("expected error")
	}
}
