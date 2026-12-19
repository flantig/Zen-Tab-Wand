package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"sync"
	"time"
)

const (
	// maxMarionetteFrameBytes caps single-frame reads to guard against corrupt length prefixes.
	maxMarionetteFrameBytes = 64 * 1024 * 1024
	// maxMarionetteLenPrefixBytes caps the ASCII digit prefix read before ':'.
	maxMarionetteLenPrefixBytes = 12
	// marionetteDefaultTimeout bounds each TCP command round-trip once connected.
	marionetteDefaultTimeout = 30 * time.Second
	// marionetteTimeoutMargin gives client reads extra headroom above WebDriver scriptTimeout.
	marionetteTimeoutMargin = 10 * time.Second
)

// MarionetteGreeting holds the initial JSON object sent by Gecko after TCP connect.
type MarionetteGreeting struct {
	ApplicationType    string `json:"applicationType"`
	MarionetteProtocol int    `json:"marionetteProtocol"`
}

// MarionetteError represents a structured WebDriver/Marionette protocol error payload.
type MarionetteError struct {
	Code       string `json:"error"`
	Message    string `json:"message"`
	Stacktrace string `json:"stacktrace"`
}

func (e *MarionetteError) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("marionette error: %s", e.Code)
	}
	return fmt.Sprintf("marionette error (%s): %s", e.Code, e.Message)
}

// MarionetteClient speaks the length-prefixed JSON Marionette protocol over TCP.
// Commands are serialized with mu because Marionette expects sequential msgIDs on one socket.
type MarionetteClient struct {
	conn            net.Conn
	reader          *bufio.Reader
	mu              sync.Mutex
	nextMsgID       int
	sessionID       string
	scriptTimeoutMs int
	stickyErr       error
}

// encodeFrame prefixes payload with its UTF-8 byte length and a colon separator.
// Marionette counts raw bytes rather than UTF-16 code units or Unicode runes.
func encodeFrame(payload []byte) []byte {
	header := strconv.Itoa(len(payload)) + ":"
	buf := make([]byte, 0, len(header)+len(payload))
	buf = append(buf, header...)
	buf = append(buf, payload...)
	return buf
}

// decodeFrame reads one <byteLen>:<json> frame from r.
// It bounds the length prefix scan to maxMarionetteLenPrefixBytes before ':' and uses ReadFull.
func decodeFrame(r *bufio.Reader) ([]byte, error) {
	var lenBuf [maxMarionetteLenPrefixBytes]byte
	prefixLen := 0
	foundColon := false
	for i := 0; i < maxMarionetteLenPrefixBytes; i++ {
		b, err := r.ReadByte()
		if err != nil {
			return nil, fmt.Errorf("read frame length: %w", err)
		}
		if b == ':' {
			foundColon = true
			break
		}
		if b < '0' || b > '9' {
			return nil, fmt.Errorf("malformed frame length byte %q", b)
		}
		lenBuf[prefixLen] = b
		prefixLen++
	}
	if !foundColon {
		return nil, fmt.Errorf("frame length prefix exceeded %d bytes without colon", maxMarionetteLenPrefixBytes)
	}
	lenStr := string(lenBuf[:prefixLen])
	if lenStr == "" {
		return nil, errors.New("malformed frame: empty length prefix")
	}
	n, err := strconv.Atoi(lenStr)
	if err != nil || n <= 0 || n > maxMarionetteFrameBytes {
		return nil, fmt.Errorf("invalid frame length %q", lenStr)
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(r, payload); err != nil {
		return nil, fmt.Errorf("read frame payload (%d bytes): %w", n, err)
	}
	return payload, nil
}

// DialMarionette retries TCP connections to addr until Gecko accepts and sends its greeting.
// Fails fast if ctx is canceled or exited closes before Marionette becomes ready.
func DialMarionette(ctx context.Context, addr string, timeout time.Duration, exited <-chan struct{}) (*MarionetteClient, error) {
	deadline := time.Now().Add(timeout)
	backoff := 100 * time.Millisecond
	waitBackoff := func() {
		sleepWithContext(ctx, backoff, exited)
		if backoff < 500*time.Millisecond {
			backoff += 100 * time.Millisecond
		}
	}
	var lastErr error

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		select {
		case <-exited:
			return nil, fmt.Errorf("zen exited before marionette became ready at %s", addr)
		default:
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timed out waiting for marionette at %s: %w", addr, lastErr)
		}

		dialer := net.Dialer{Timeout: 2 * time.Second}
		conn, err := dialer.DialContext(ctx, "tcp", addr)
		if err != nil {
			lastErr = err
			waitBackoff()
			continue
		}

		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		reader := bufio.NewReader(conn)
		raw, err := decodeFrame(reader)
		if err != nil {
			_ = conn.Close()
			lastErr = fmt.Errorf("greeting read failed: %w", err)
			waitBackoff()
			continue
		}

		var greeting MarionetteGreeting
		if err := json.Unmarshal(raw, &greeting); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("decode marionette greeting %q: %w", string(raw), err)
		}
		if greeting.MarionetteProtocol < 3 {
			_ = conn.Close()
			return nil, fmt.Errorf("unsupported marionette protocol version %d", greeting.MarionetteProtocol)
		}
		_ = conn.SetReadDeadline(time.Time{})

		return &MarionetteClient{
			conn:   conn,
			reader: reader,
		}, nil
	}
}

// sleepWithContext blocks for d unless ctx is canceled or abort closes first.
// Passing a nil abort channel disables early process-exit wakeup.
func sleepWithContext(ctx context.Context, d time.Duration, abort <-chan struct{}) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-abort:
	case <-t.C:
	}
}

// failLocked closes the socket and latches err as sticky so later calls do not read a desynced stream.
// Caller must hold c.mu.
func (c *MarionetteClient) failLocked(err error) error {
	if c.conn != nil {
		_ = c.conn.Close()
		c.conn = nil
	}
	if c.stickyErr == nil {
		c.stickyErr = err
	}
	return c.stickyErr
}

// failIO closes the socket and latches an I/O error, mapping context cancellations and
// caller-supplied context deadlines to ctx.Err()/context.DeadlineExceeded cleanly.
// Caller must hold c.mu.
func (c *MarionetteClient) failIO(ctx context.Context, usedCtxDeadline bool, op, method string, err error) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return c.failLocked(fmt.Errorf("%s %s canceled: %w", op, method, ctxErr))
	}
	if usedCtxDeadline && errors.Is(err, os.ErrDeadlineExceeded) {
		return c.failLocked(fmt.Errorf("%s %s canceled: %w", op, method, context.DeadlineExceeded))
	}
	return c.failLocked(fmt.Errorf("%s %s: %w", op, method, err))
}

// sendCommand sends [0, msgID, method, params] and reads the matching [1, msgID, err, result] frame.
// Any I/O, framing, or correlation failure closes the connection and latches a sticky error;
// protocol-level *MarionetteError responses keep the stream healthy.
func (c *MarionetteClient) sendCommand(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.stickyErr != nil {
		return nil, c.stickyErr
	}
	if c.conn == nil {
		return nil, errors.New("marionette client is closed")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	c.nextMsgID++
	msgID := c.nextMsgID
	if params == nil {
		params = map[string]any{}
	}

	reqBytes, err := json.Marshal([]any{0, msgID, method, params})
	if err != nil {
		return nil, fmt.Errorf("marshal %s: %w", method, err)
	}

	conn := c.conn
	cmdTimeout := marionetteDefaultTimeout
	if c.scriptTimeoutMs > 0 {
		cmdTimeout = max(cmdTimeout, time.Duration(c.scriptTimeoutMs)*time.Millisecond+marionetteTimeoutMargin)
	}
	usedCtxDeadline := false
	deadline := time.Now().Add(cmdTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
		usedCtxDeadline = true
	}
	// Apply deadline and schedule its clear before registering AfterFunc so LIFO defers
	// run stopCancel first and an already-canceled ctx triggers AfterFunc after SetDeadline.
	_ = conn.SetDeadline(deadline)
	defer func() { _ = conn.SetDeadline(time.Time{}) }()

	stopCancel := context.AfterFunc(ctx, func() {
		_ = conn.SetDeadline(time.Now())
	})
	defer stopCancel()

	if err := ctx.Err(); err != nil {
		return nil, err
	}

	if _, err := conn.Write(encodeFrame(reqBytes)); err != nil {
		return nil, c.failIO(ctx, usedCtxDeadline, "write", method, err)
	}

	respBytes, err := decodeFrame(c.reader)
	if err != nil {
		return nil, c.failIO(ctx, usedCtxDeadline, "read", method+" response", err)
	}

	var envelope []json.RawMessage
	if err := json.Unmarshal(respBytes, &envelope); err != nil {
		return nil, c.failLocked(fmt.Errorf("decode %s envelope: %w", method, err))
	}
	if len(envelope) != 4 {
		return nil, c.failLocked(fmt.Errorf("unexpected %s response length %d", method, len(envelope)))
	}

	var respType, respID int
	if err := json.Unmarshal(envelope[0], &respType); err != nil || respType != 1 {
		return nil, c.failLocked(fmt.Errorf("unexpected %s response type %s", method, string(envelope[0])))
	}
	if err := json.Unmarshal(envelope[1], &respID); err != nil || respID != msgID {
		return nil, c.failLocked(fmt.Errorf("mismatched %s response id %s (want %d)", method, string(envelope[1]), msgID))
	}

	errSlot := bytes.TrimSpace(envelope[2])
	if len(errSlot) > 0 && !bytes.Equal(errSlot, []byte("null")) {
		var mErr MarionetteError
		if uErr := json.Unmarshal(errSlot, &mErr); uErr != nil {
			return nil, fmt.Errorf("marionette %s error: %s", method, string(errSlot))
		}
		return nil, &mErr
	}
	return envelope[3], nil
}

// NewSession starts a WebDriver/Marionette session and stores its sessionId.
func (c *MarionetteClient) NewSession(ctx context.Context, capabilities map[string]any) error {
	params := map[string]any{}
	if len(capabilities) > 0 {
		params["capabilities"] = capabilities
	}
	raw, err := c.sendCommand(ctx, "WebDriver:NewSession", params)
	if err != nil {
		return err
	}
	var resp struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("decode NewSession response: %w", err)
	}
	c.mu.Lock()
	c.sessionID = resp.SessionID
	c.mu.Unlock()
	return nil
}

// SetScriptTimeout configures WebDriver's script timeout via WebDriver:SetTimeouts and records it
// so sendCommand keeps the TCP deadline longer than Gecko's async script timeout.
func (c *MarionetteClient) SetScriptTimeout(ctx context.Context, ms int) error {
	if ms <= 0 {
		return fmt.Errorf("script timeout must be positive, got %d", ms)
	}
	if _, err := c.sendCommand(ctx, "WebDriver:SetTimeouts", map[string]any{"script": ms}); err != nil {
		return err
	}
	c.mu.Lock()
	c.scriptTimeoutMs = ms
	c.mu.Unlock()
	return nil
}

// SetContext switches Gecko between "content" and "chrome" contexts.
// Chrome context requires Zen to be started with MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1.
func (c *MarionetteClient) SetContext(ctx context.Context, name string) error {
	_, err := c.sendCommand(ctx, "Marionette:SetContext", map[string]any{"value": name})
	return err
}

// ExecuteScript runs synchronous JS in the active context and returns its JSON value slot.
func (c *MarionetteClient) ExecuteScript(ctx context.Context, script string, args []any) (json.RawMessage, error) {
	if args == nil {
		args = []any{}
	}
	raw, err := c.sendCommand(ctx, "WebDriver:ExecuteScript", map[string]any{
		"script": script,
		"args":   args,
	})
	if err != nil {
		return nil, err
	}
	return unwrapValueField(raw)
}

// ExecuteAsyncScript runs JS whose final argument is a resolve callback and returns the resolved value.
// Timeout duration is configured via SetScriptTimeout rather than per-call arguments.
func (c *MarionetteClient) ExecuteAsyncScript(ctx context.Context, script string, args []any) (json.RawMessage, error) {
	if args == nil {
		args = []any{}
	}
	raw, err := c.sendCommand(ctx, "WebDriver:ExecuteAsyncScript", map[string]any{
		"script": script,
		"args":   args,
	})
	if err != nil {
		return nil, err
	}
	return unwrapValueField(raw)
}

// unwrapValueField extracts the WebDriver {"value": ...} slot from a script or screenshot result.
// An omitted or empty value slot normalizes to JSON null.
func unwrapValueField(raw json.RawMessage) (json.RawMessage, error) {
	var wrapper struct {
		Value json.RawMessage `json:"value"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return nil, fmt.Errorf("unwrap script value: %w", err)
	}
	if len(wrapper.Value) == 0 {
		return json.RawMessage("null"), nil
	}
	return wrapper.Value, nil
}

// PerformActions dispatches W3C WebDriver input actions (mouse moves, clicks, keys).
func (c *MarionetteClient) PerformActions(ctx context.Context, actions []any) error {
	_, err := c.sendCommand(ctx, "WebDriver:PerformActions", map[string]any{"actions": actions})
	return err
}

// TakeScreenshot captures the active window/viewport as decoded PNG bytes.
func (c *MarionetteClient) TakeScreenshot(ctx context.Context, full bool) ([]byte, error) {
	raw, err := c.sendCommand(ctx, "WebDriver:TakeScreenshot", map[string]any{"full": full})
	if err != nil {
		return nil, err
	}
	val, err := unwrapValueField(raw)
	if err != nil {
		return nil, err
	}
	var encoded string
	if err := json.Unmarshal(val, &encoded); err != nil {
		return nil, fmt.Errorf("decode screenshot base64 string: %w", err)
	}
	return base64.StdEncoding.DecodeString(encoded)
}

// DeleteSession ends the active Marionette session if one was created.
func (c *MarionetteClient) DeleteSession(ctx context.Context) error {
	c.mu.Lock()
	hasSession := c.sessionID != ""
	c.mu.Unlock()
	if !hasSession {
		return nil
	}
	_, err := c.sendCommand(ctx, "WebDriver:DeleteSession", map[string]any{})
	c.mu.Lock()
	c.sessionID = ""
	c.mu.Unlock()
	return err
}

// Close closes the underlying TCP socket.
func (c *MarionetteClient) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return nil
	}
	err := c.conn.Close()
	c.conn = nil
	return err
}
