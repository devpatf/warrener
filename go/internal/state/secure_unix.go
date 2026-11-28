//go:build !windows

package state

// SecureDir is a no-op: on unix the state is protected by its modes (dir 0700, file 0600).
func SecureDir(string) error { return nil }
