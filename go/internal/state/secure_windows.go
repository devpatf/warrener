//go:build windows

package state

import (
	"os"

	"golang.org/x/sys/windows"
)

// stateDirSecurity: SYSTEM and Administrators only, not inherited from %ProgramData% (where every
// user may read). Windows ignores the unix file modes the store passes.
const stateDirSecurity = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"

// SecureDir creates dir and replaces its DACL, so the private key and tokens are never readable by users.
func SecureDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	sd, err := windows.SecurityDescriptorFromString(stateDirSecurity)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
}
