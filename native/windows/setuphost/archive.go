package main

import (
	"archive/zip"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"io/fs"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
)

const (
	archiveMagic = "ROOSTSERVICEZIP1"
	trailerSize  = int64(8 + len(archiveMagic))
	maxArchive   = 256 << 20
	maxEntry     = 256 << 20
	maxExpanded  = 1 << 30
	installer    = "service-install.ps1"
)

var requiredFiles = [...]string{installer, "RoostTray.exe", "RoostService.exe", "runtime/node.exe", "backend/service.mjs"}

func setupArchive(r io.ReaderAt, size int64) (*zip.Reader, error) {
	bad := errors.New("invalid or missing service ZIP overlay")
	var footer [trailerSize]byte
	if size <= trailerSize {
		return nil, bad
	}
	if _, err := r.ReadAt(footer[:], size-trailerSize); err != nil || string(footer[8:]) != archiveMagic {
		return nil, bad
	}
	n := binary.LittleEndian.Uint64(footer[:8])
	if n < 22 || n > maxArchive || n >= uint64(size-trailerSize) {
		return nil, bad
	}
	section := io.NewSectionReader(r, size-trailerSize-int64(n), int64(n))
	var first [4]byte
	var eocd [22]byte
	if _, err := section.ReadAt(first[:], 0); err != nil || string(first[:]) != "PK\x03\x04" {
		return nil, bad
	}
	if _, err := section.ReadAt(eocd[:], int64(n)-22); err != nil || string(eocd[:4]) != "PK\x05\x06" {
		return nil, bad
	}
	count := binary.LittleEndian.Uint16(eocd[10:12])
	centralSize, centralStart := binary.LittleEndian.Uint32(eocd[12:16]), binary.LittleEndian.Uint32(eocd[16:20])
	if binary.LittleEndian.Uint32(eocd[4:8]) != 0 || binary.LittleEndian.Uint16(eocd[8:10]) != count ||
		count == 0 || count == 65535 || binary.LittleEndian.Uint16(eocd[20:]) != 0 || uint64(centralStart)+uint64(centralSize) != n-22 {
		return nil, bad
	}
	z, err := zip.NewReader(section, int64(n))
	if err != nil || len(z.File) != int(count) {
		return nil, bad
	}
	return z, nil
}

var reservedName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9]|lpt[0-9]) *(\.|$)`)
var shortAlias = regexp.MustCompile(`~[0-9]+(\.|$)`)

func safeZIPComponent(part string) bool {
	if len(part) == 0 || len(part) > 255 || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") || reservedName.MatchString(part) || shortAlias.MatchString(part) {
		return false
	}
	for _, c := range part {
		if c < 0x20 || c > 0x7e || strings.ContainsRune(`<>:"\|?*`, c) {
			return false
		}
	}
	return true
}

type zipPath struct {
	name string
	dir  bool
}

func validateMembers(z *zip.Reader) error {
	paths := make(map[string]zipPath)
	explicit := make(map[string]bool)
	var expanded uint64
	for _, f := range z.File {
		dir := strings.HasSuffix(f.Name, "/")
		name := strings.TrimSuffix(f.Name, "/")
		parts := strings.Split(name, "/")
		mode := f.Mode().Type()
		dos := f.ExternalAttrs & 0xffff
		unixType := f.ExternalAttrs >> 28
		if len(name) > 2048 || len(parts) > 64 || !f.Mode().IsRegular() && mode != fs.ModeDir ||
			(mode == fs.ModeDir) != dir || (unixType != 0 && ((!dir && unixType != 8) || (dir && unixType != 4))) || dos&0x440 != 0 || (!dir && dos&0x10 != 0) ||
			(dir && (f.UncompressedSize64 != 0 || f.CompressedSize64 != 0 || f.CRC32 != 0)) ||
			(f.Method != zip.Store && f.Method != zip.Deflate) || f.Flags & ^uint16(0x80e) != 0 ||
			f.UncompressedSize64 > maxEntry || f.CompressedSize64 > maxArchive {
			return errors.New("unsupported service ZIP member")
		}
		expanded += f.UncompressedSize64
		if expanded > maxExpanded {
			return errors.New("service ZIP exceeds expansion limit")
		}
		if _, ok := explicit[name]; ok {
			return errors.New("duplicate service ZIP member")
		}
		explicit[name] = !dir && f.UncompressedSize64 != 0
		for i, part := range parts {
			if !safeZIPComponent(part) {
				return errors.New("unsafe service ZIP path")
			}
			prefix := strings.Join(parts[:i+1], "/")
			key := strings.ToLower(prefix)
			entry := zipPath{prefix, dir || i+1 < len(parts)}
			if prev, ok := paths[key]; ok && prev != entry {
				return errors.New("service ZIP path collision")
			}
			paths[key] = entry
		}
	}
	for _, name := range requiredFiles {
		if !explicit[name] {
			return errors.New("service ZIP lacks a required file")
		}
	}
	return nil
}

// A nil root checks the archive, without extracting or running any member.
// A nonnil root is a fresh, private directory owned by the elevated process.
func unpack(z *zip.Reader, root *os.Root) error {
	if err := validateMembers(z); err != nil {
		return err
	}
	for _, f := range z.File {
		if strings.HasSuffix(f.Name, "/") {
			if root != nil && root.MkdirAll(strings.TrimSuffix(f.Name, "/"), 0700) != nil {
				return errors.New("could not create extracted directory")
			}
			continue
		}
		if err := unpackFile(f, root); err != nil {
			return err
		}
	}
	return nil
}

func unpackFile(f *zip.File, root *os.Root) error {
	r, err := f.Open()
	if err != nil {
		return errors.New("could not open service ZIP member")
	}
	defer r.Close()
	h := crc32.NewIEEE()
	var dst io.Writer = h
	var out *os.File
	if root != nil {
		if err := root.MkdirAll(path.Dir(f.Name), 0700); err != nil {
			return errors.New("could not create extracted directory")
		}
		out, err = root.OpenFile(f.Name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return errors.New("could not exclusively create extracted file")
		}
		dst = io.MultiWriter(out, h)
	}
	size, copyErr := io.Copy(dst, io.LimitReader(r, int64(f.UncompressedSize64)+1))
	if out != nil && out.Close() != nil {
		return errors.New("could not close extracted file")
	}
	if copyErr != nil || uint64(size) != f.UncompressedSize64 || h.Sum32() != f.CRC32 {
		return errors.New("service ZIP member failed size, CRC or extraction check")
	}
	return nil
}

type options struct {
	help, check, uninstall, quiet bool
	currentDesktopOwner           bool
	port                          string
}

func parseOptions(args []string) (options, error) {
	var opts options
	bad := errors.New("invalid options; see --help")
	seen := make(map[string]bool)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if seen[arg] {
			return options{}, bad
		}
		seen[arg] = true
		switch arg {
		case "--help":
			opts.help = true
		case "--check-archive":
			opts.check = true
		case "--uninstall":
			opts.uninstall = true
		case "--quiet":
			opts.quiet = true
		case "--desktop-owner-current-user":
			opts.currentDesktopOwner = true
		case "--port":
			i++
			if i >= len(args) {
				return options{}, bad
			}
			port, err := strconv.ParseUint(args[i], 10, 16)
			if err != nil || port == 0 || args[i] != strconv.FormatUint(port, 10) {
				return options{}, bad
			}
			opts.port = args[i]
		default:
			return options{}, bad
		}
	}
	if ((opts.help || opts.check) && len(seen) != 1) || (opts.uninstall && opts.port != "") ||
		(opts.currentDesktopOwner && (!opts.quiet || opts.uninstall)) {
		return options{}, bad
	}
	return opts, nil
}
