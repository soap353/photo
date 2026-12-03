//go:build !windows

package api

import "syscall"

func getDiskUsage(path string) (totalBytes, freeBytes int64) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0
	}
	bsize := uint64(st.Bsize)
	return int64(st.Blocks * bsize), int64(st.Bavail * bsize)
}
