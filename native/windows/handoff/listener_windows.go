package handoff

import (
	"encoding/binary"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The host puts its authenticated Node child in a fresh private job at
// CreateProcess time. Require that child to be the job's only process.
func workerPID(job windows.Handle) (uint32, error) {
	var list struct {
		assigned, listed uint32
		pid              uintptr
	}
	var pin runtime.Pinner
	pin.Pin(&list)
	defer pin.Unpin()
	if err := windows.QueryInformationJobObject(job, windows.JobObjectBasicProcessIdList,
		uintptr(unsafe.Pointer(&list)), uint32(unsafe.Sizeof(list)), nil); err != nil {
		return 0, err
	}
	if list.assigned != 1 || list.listed != 1 || list.pid == 0 || list.pid != uintptr(uint32(list.pid)) {
		return 0, errUnavailable
	}
	return uint32(list.pid), nil
}

var getExtendedTCPTable = windows.NewLazySystemDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")

const (
	tcpTableOwnerPIDListener = 3  // TCP_TABLE_CLASS
	tcpRowBytes              = 24 // MIB_TCPROW_OWNER_PID: six DWORDs.
	ipv4Loopback             = 0x7f000001
)

type listener struct {
	address uint32
	port    uint16
	pid     uint32
}

func ipv4Listeners() ([]listener, error) {
	buf := make([]byte, 4096)
	for range 3 {
		size := uint32(len(buf))
		var pin runtime.Pinner
		pin.Pin(&buf[0])
		pin.Pin(&size)
		result, _, _ := getExtendedTCPTable.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)),
			0, windows.AF_INET, tcpTableOwnerPIDListener, 0)
		pin.Unpin()
		if result == uintptr(windows.ERROR_INSUFFICIENT_BUFFER) && size > uint32(len(buf)) && size <= 16*1024*1024 {
			buf = make([]byte, size)
			continue
		}
		if result != 0 || size < 4 || size > uint32(len(buf)) {
			return nil, errUnavailable
		}
		count := binary.LittleEndian.Uint32(buf[:4])
		if count > (size-4)/tcpRowBytes {
			return nil, errUnavailable
		}
		rows := make([]listener, 0, count)
		for i := range count {
			row := buf[4+i*tcpRowBytes:]
			rows = append(rows, listener{binary.BigEndian.Uint32(row[4:8]), binary.BigEndian.Uint16(row[8:10]), binary.LittleEndian.Uint32(row[20:24])})
		}
		return rows, nil
	}
	return nil, errUnavailable
}

// Read the actual configured worker port from the kernel, once the worker has
// announced readiness. Do not reread settings.json (an edit is for next start).
func loopbackPort(pid uint32) (uint16, error) {
	rows, err := ipv4Listeners()
	if err != nil || pid == 0 {
		return 0, errUnavailable
	}
	var port uint16
	for _, row := range rows {
		if row.pid == pid {
			if port != 0 || row.address != ipv4Loopback || row.port == 0 {
				return 0, errUnavailable
			}
			port = row.port
		}
	}
	if !exclusiveLoopback(rows, port, pid) {
		return 0, errUnavailable
	}
	return port, nil
}

func ownsLoopbackPort(port uint16, pid uint32) bool {
	rows, err := ipv4Listeners()
	return err == nil && exclusiveLoopback(rows, port, pid)
}

func exclusiveLoopback(rows []listener, port uint16, pid uint32) bool {
	if port == 0 || pid == 0 {
		return false
	}
	found := false
	for _, row := range rows {
		if row.port == port && (row.address == ipv4Loopback || row.address == 0) {
			if found || row.address == 0 || row.pid != pid {
				return false
			}
			found = true
		}
	}
	return found
}
