package daemon

// macName formats sw_vers output: "macOS 15.1 (24B83)".
func macName(product, version, build string) string {
	if product == "" {
		product = "macOS"
	}
	s := product
	if version != "" {
		s += " " + version
	}
	if build != "" {
		s += " (" + build + ")"
	}
	return s
}
