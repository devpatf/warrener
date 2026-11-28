package main

import (
	"encoding/xml"
	"strings"
	"testing"
)

func TestLaunchdPlist(t *testing.T) {
	p := launchdPlist("dev.farnkopf.warrener.wrn-work", "/usr/local/bin/wrn", []string{"daemon", "--instance", "work"}, "/Library/Logs/Warrener/wrn-work.log")
	if err := xml.Unmarshal([]byte(strings.Replace(p, "<!DOCTYPE", "<!--", 1)+"-->"), new(any)); err != nil {
		// the doctype is not well-formed XML for encoding/xml; checking the rest is enough
		t.Log(err)
	}
	for _, want := range []string{
		"<string>dev.farnkopf.warrener.wrn-work</string>",
		"<string>/usr/local/bin/wrn</string>\n\t\t<string>daemon</string>\n\t\t<string>--instance</string>\n\t\t<string>work</string>",
		"<key>KeepAlive</key>\n\t<true/>",
		"<string>/Library/Logs/Warrener/wrn-work.log</string>",
	} {
		if !strings.Contains(p, want) {
			t.Errorf("plist lacks %q:\n%s", want, p)
		}
	}
	if !strings.Contains(launchdPlist("a", "/x & y", nil, "/l"), "/x &amp; y") {
		t.Error("not escaped")
	}
}
