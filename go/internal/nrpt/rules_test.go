package nrpt

import (
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestRules(t *testing.T) {
	if r := Rules("wrn0", nil, []string{"net.example"}, false); r != nil {
		t.Fatalf("rules without servers: %+v", r)
	}
	if r := Rules("wrn0", []string{"10.42.42.1"}, nil, false); r != nil {
		t.Fatalf("rules without domains: %+v", r)
	}
	r := Rules("wrn0", []string{"10.42.42.1", "fd42::1"}, []string{"~Net.Example.", "net.example", "", "lab.example"}, false)
	if len(r) != 1 {
		t.Fatalf("want 1 rule, got %+v", r)
	}
	if strings.Join(r[0].Names, ",") != ".net.example,.lab.example" || strings.Join(r[0].Servers, ";") != "10.42.42.1;fd42::1" {
		t.Fatalf("rule: %+v", r[0])
	}
	if r[0].Comment != "Warrener wrn0" {
		t.Fatalf("comment %q", r[0].Comment)
	}
	guid := regexp.MustCompile(`^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$`)
	if !guid.MatchString(r[0].Key) {
		t.Fatalf("key %q is not GUID-shaped", r[0].Key)
	}
	if again := Rules("wrn0", []string{"10.42.42.1"}, []string{"x.example"}, false); again[0].Key != r[0].Key {
		t.Fatal("rule key not stable per interface and index")
	}
	if other := Rules("wrn-work", []string{"10.42.42.1"}, []string{"x.example"}, false); other[0].Key == r[0].Key {
		t.Fatal("rule keys of two instances collide")
	}
}

func TestRulesSplitAtFiftyNames(t *testing.T) {
	var doms []string
	for i := range 120 {
		doms = append(doms, "z"+strings.Repeat("a", i%7)+string(rune('a'+i%26))+".example"+string(rune('a'+i/26)))
	}
	r := Rules("wrn0", []string{"10.42.42.1"}, doms, false)
	if len(r) != 3 || len(r[0].Names) != 50 || len(r[1].Names) != 50 || len(r[2].Names) != 20 {
		t.Fatalf("split: %d rules", len(r))
	}
	if r[0].Key == r[1].Key {
		t.Fatal("same key for two rules")
	}
}

func TestRulesAllNames(t *testing.T) {
	r := Rules("wrn0", []string{"10.42.42.1"}, []string{"net.example"}, true)
	if len(r) != 1 || !slices.Equal(r[0].Names, []string{".net.example", "."}) {
		t.Fatalf("rules = %+v", r)
	}
	if r := Rules("wrn0", []string{"10.42.42.1"}, nil, true); len(r) != 1 || !slices.Equal(r[0].Names, []string{"."}) {
		t.Errorf("only all names: %+v", r)
	}
}
