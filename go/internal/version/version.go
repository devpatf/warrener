// Package version holds build metadata injected with -ldflags -X.
package version

// Version is set at build time:
//
//	-ldflags "-X github.com/devpatf/warrener/go/internal/version.Version=v1.2.3"
var Version = "dev"

// Commit is the VCS revision, set at build time.
var Commit = ""
