// Linux launcher that ties the child Xray process to the OAP app process.
package main

import (
	"fmt"
	"os"
	"runtime"
	"strconv"
	"syscall"
)

func main() {
	if len(os.Args) < 3 {
		os.Exit(64)
	}
	parent, err := strconv.Atoi(os.Args[1])
	if err != nil || parent <= 1 {
		os.Exit(64)
	}
	runtime.LockOSThread()
	// PR_SET_PDEATHSIG. Check the original parent after arming the signal,
	// so an app exiting while this launcher starts still stops the tunnel.
	_, _, errno := syscall.RawSyscall6(syscall.SYS_PRCTL, 1, uintptr(syscall.SIGTERM), 0, 0, 0, 0)
	if errno != 0 || os.Getppid() != parent {
		os.Exit(1)
	}
	if err := syscall.Exec(os.Args[2], os.Args[2:], os.Environ()); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
