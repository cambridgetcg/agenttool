// Independent pure-Go stdlib cross-language wire interop verifier.
// Speaks raw binary Plan 9 9P2000 and raw RFC 1459 / IRCv3 over OS stdio pipes
// directly to the Bun/TypeScript @agenttool/retro-doors servers.
package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
)

func putStr(b []byte, s string) []byte {
	b = binary.LittleEndian.AppendUint16(b, uint16(len(s)))
	return append(b, s...)
}

func readStr(p []byte) (string, []byte, error) {
	if len(p) < 2 {
		return "", nil, fmt.Errorf("short string")
	}
	n := int(binary.LittleEndian.Uint16(p[:2]))
	if len(p) < 2+n {
		return "", nil, fmt.Errorf("truncated string")
	}
	return string(p[2 : 2+n]), p[2+n:], nil
}

func rpc9p(w io.Writer, r io.Reader, typ byte, tag uint16, payload []byte) (byte, uint16, []byte, error) {
	frame := make([]byte, 7+len(payload))
	binary.LittleEndian.PutUint32(frame[0:4], uint32(len(frame)))
	frame[4] = typ
	binary.LittleEndian.PutUint16(frame[5:7], tag)
	copy(frame[7:], payload)
	if _, err := w.Write(frame); err != nil {
		return 0, 0, nil, err
	}
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, 0, nil, err
	}
	sz := binary.LittleEndian.Uint32(hdr[:])
	if sz < 7 || sz > 65536 {
		return 0, 0, nil, fmt.Errorf("invalid reply size %d", sz)
	}
	rest := make([]byte, sz-4)
	if _, err := io.ReadFull(r, rest); err != nil {
		return 0, 0, nil, err
	}
	return rest[0], binary.LittleEndian.Uint16(rest[1:3]), rest[3:], nil
}

func verify9P(bunPath, bin9p, collabDB, dataDB, notesDir string) error {
	cmd := exec.Command(bunPath, bin9p, "stdio",
		"--collab-db", collabDB,
		"--data-db", dataDB,
		"--notes-dir", notesDir,
	)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Wait()
	}()

	// 1. Tversion (Styx / 9P2000)
	vp := putStr(binary.LittleEndian.AppendUint32(nil, 16384), "9P2000")
	rt, _, rp, err := rpc9p(stdin, stdout, 100, 0xFFFF, vp)
	if err != nil || rt != 101 {
		return fmt.Errorf("Tversion failed: rt=%d err=%v", rt, err)
	}
	ver, _, err := readStr(rp[4:])
	if err != nil || ver != "9P2000" {
		return fmt.Errorf("unexpected negotiated version %q err=%v", ver, err)
	}

	// 2. Tattach with rooted aname="collab/ws_alpha"
	ap := binary.LittleEndian.AppendUint32(nil, 1)
	ap = binary.LittleEndian.AppendUint32(ap, 0xFFFFFFFF)
	ap = putStr(ap, "go-interop")
	ap = putStr(ap, "collab/ws_alpha")
	rt, _, _, err = rpc9p(stdin, stdout, 104, 1, ap)
	if err != nil || rt != 105 {
		return fmt.Errorf("Tattach failed: rt=%d err=%v", rt, err)
	}

	// 3. Twalk to status.txt (fid 1 -> newfid 2)
	wp := binary.LittleEndian.AppendUint32(nil, 1)
	wp = binary.LittleEndian.AppendUint32(wp, 2)
	wp = binary.LittleEndian.AppendUint16(wp, 1)
	wp = putStr(wp, "status.txt")
	rt, _, _, err = rpc9p(stdin, stdout, 110, 2, wp)
	if err != nil || rt != 111 {
		return fmt.Errorf("Twalk status.txt failed: rt=%d err=%v", rt, err)
	}

	// 4. Topen OREAD on fid 2
	op := append(binary.LittleEndian.AppendUint32(nil, 2), 0)
	rt, _, _, err = rpc9p(stdin, stdout, 112, 3, op)
	if err != nil || rt != 113 {
		return fmt.Errorf("Topen failed: rt=%d err=%v", rt, err)
	}

	// 5. Tread fid 2 offset 0 count 4096
	trp := binary.LittleEndian.AppendUint32(nil, 2)
	trp = binary.LittleEndian.AppendUint64(trp, 0)
	trp = binary.LittleEndian.AppendUint32(trp, 4096)
	rt, _, rp, err = rpc9p(stdin, stdout, 116, 4, trp)
	if err != nil || rt != 117 {
		return fmt.Errorf("Tread failed: rt=%d err=%v", rt, err)
	}
	n := binary.LittleEndian.Uint32(rp[:4])
	body := string(rp[4 : 4+n])
	if !strings.Contains(body, "workspace: ws_alpha") || !strings.Contains(body, "authority=none") {
		return fmt.Errorf("unexpected status.txt body: %q", body)
	}

	// 6. Verify Twrite fails closed with Rerror (107)
	twp := binary.LittleEndian.AppendUint32(nil, 2)
	twp = binary.LittleEndian.AppendUint64(twp, 0)
	twp = binary.LittleEndian.AppendUint32(twp, 3)
	twp = append(twp, "bad"...)
	rt, _, rp, err = rpc9p(stdin, stdout, 118, 5, twp)
	if err != nil || rt != 107 {
		return fmt.Errorf("expected Rerror on Twrite, got rt=%d err=%v", rt, err)
	}
	ename, _, _ := readStr(rp)
	if !strings.Contains(ename, "authority=none") {
		return fmt.Errorf("unexpected Rerror text: %q", ename)
	}

	// 7. Verify rooted escape attempt Twalk ["..", "ws_beta"] returns partial/error without exposing ws_beta
	esc := binary.LittleEndian.AppendUint32(nil, 1)
	esc = binary.LittleEndian.AppendUint32(esc, 3)
	esc = binary.LittleEndian.AppendUint16(esc, 2)
	esc = putStr(esc, "..")
	esc = putStr(esc, "ws_beta")
	rt, _, rp, err = rpc9p(stdin, stdout, 110, 6, esc)
	if err != nil {
		return err
	}
	if rt == 111 && binary.LittleEndian.Uint16(rp[:2]) == 2 {
		return fmt.Errorf("SECURITY FAILURE: escaped rooted aname into ws_beta")
	}
	return nil
}

func verifyIRC(bunPath, binIrc, collabDB string) error {
	cmd := exec.Command(bunPath, binIrc, "stdio", "--collab-db", collabDB)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	_, err = io.WriteString(stdin, strings.Join([]string{
		"CAP LS 302",
		"CAP REQ :message-tags server-time batch draft/chathistory",
		"NICK go_client",
		"USER go 0 * :Go Interop",
		"CAP END",
		"JOIN #collab-ws_alpha",
		"CHATHISTORY LATEST #collab-ws_alpha * 10",
		"PRIVMSG #collab-ws_alpha :attempt write",
		"QUIT",
		"",
	}, "\r\n"))
	if err != nil {
		return err
	}
	_ = stdin.Close()

	scanner := bufio.NewScanner(stdout)
	var sawWelcome, sawBatchOpen, sawReport, sawReadOnlyRefusal bool
	for scanner.Scan() {
		line := scanner.Text()
		if strings.Contains(line, " 001 go_client ") {
			sawWelcome = true
		}
		if strings.Contains(line, " BATCH +") && strings.Contains(line, "chathistory") {
			sawBatchOpen = true
		}
		if strings.Contains(line, "PRIVMSG #collab-ws_alpha") && strings.Contains(line, "Adopt rooted 9P attach") {
			sawReport = true
		}
		if strings.Contains(line, " 404 go_client #collab-ws_alpha ") && strings.Contains(line, "authority=none") {
			sawReadOnlyRefusal = true
		}
	}
	_ = cmd.Wait()
	if !sawWelcome || !sawBatchOpen || !sawReport || !sawReadOnlyRefusal {
		return fmt.Errorf("IRC interop incomplete: welcome=%v batch=%v report=%v refusal=%v",
			sawWelcome, sawBatchOpen, sawReport, sawReadOnlyRefusal)
	}
	return nil
}

func main() {
	if len(os.Args) != 7 {
		fmt.Fprintf(os.Stderr, "usage: interop <bun> <bin9p> <binIrc> <collabDB> <dataDB> <notesDir>\n")
		os.Exit(2)
	}
	if err := verify9P(os.Args[1], os.Args[2], os.Args[4], os.Args[5], os.Args[6]); err != nil {
		fmt.Fprintf(os.Stderr, "9P interop failed: %v\n", err)
		os.Exit(1)
	}
	if err := verifyIRC(os.Args[1], os.Args[3], os.Args[4]); err != nil {
		fmt.Fprintf(os.Stderr, "IRC interop failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Println("GO_INTEROP_OK: 9P2000 + IRCv3")
}
