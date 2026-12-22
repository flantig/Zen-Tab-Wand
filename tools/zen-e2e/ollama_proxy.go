package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Prompt kinds, keyed off the opening sentence of each builder in modules/ollama-prompts.mjs.
const (
	kindUnified  = "unified"
	kindFresh    = "fresh"
	kindExisting = "classify-existing"
	kindMerge    = "merge"
	kindTitle    = "title-terms"
	kindWarmup   = "warmup"
	kindUnknown  = "unknown"

	proxyShutdownWait = 2 * time.Second
	proxyHoldMaxWait  = 5 * time.Minute
	proxyMaxBody      = 32 << 20
)

var (
	promptTabLine = regexp.MustCompile(`(?m)^(\d+)\. (\S+) - "(.*)"$`)
	mergeCatLine  = regexp.MustCompile(`(?m)^- "(.+?)" \(\d+ tabs?\) - `)
)

var promptKindPrefixes = []struct{ prefix, kind string }{
	{"Categorize each browser tab", kindExisting},
	{"Sort the browser tabs below", kindUnified},
	{"Look at all these browser tabs", kindFresh},
	{"Review the proposed browser tab categories", kindMerge},
	{"Assign each candidate title chip", kindTitle},
}

// promptTab is one numbered tab line from a classification prompt plus the answer the model gave.
type promptTab struct {
	Index int    `json:"index"`
	Host  string `json:"host"`
	Title string `json:"title"`
	Group string `json:"group,omitempty"`
}

// proxyRequest is one recorded /api/generate exchange. Classify is the 1-based classification
// number (0 for merge, warmup, and other calls). Response is the model's raw JSON text.
type proxyRequest struct {
	Seq        int               `json:"seq"`
	Kind       string            `json:"kind"`
	Classify   int               `json:"classify"`
	Streamed   bool              `json:"streamed"`
	Tabs       []promptTab       `json:"tabs,omitempty"`
	Categories []string          `json:"categories,omitempty"`
	MergeMap   map[string]string `json:"mergeMap,omitempty"`
	Response   string            `json:"response,omitempty"`
	Status     int               `json:"status"`
	ElapsedMs  int64             `json:"elapsedMs"`
	Error      string            `json:"error,omitempty"`
}

func (r proxyRequest) isClassification() bool {
	return r.Kind == kindUnified || r.Kind == kindFresh || r.Kind == kindExisting
}

// classifyPrompt returns the prompt kind; an empty prompt is Ollama's model-warmup call.
func classifyPrompt(prompt string) string {
	if strings.TrimSpace(prompt) == "" {
		return kindWarmup
	}
	for _, p := range promptKindPrefixes {
		if strings.HasPrefix(prompt, p.prefix) {
			return p.kind
		}
	}
	return kindUnknown
}

// parsePromptTabs extracts the numbered `N. host - "title"` lines (Summary lines are indented
// and never match). Titles come back as sent, already whitespace-collapsed by the prompt.
func parsePromptTabs(prompt string) []promptTab {
	var tabs []promptTab
	for _, m := range promptTabLine.FindAllStringSubmatch(prompt, -1) {
		idx, _ := strconv.Atoi(m[1])
		tabs = append(tabs, promptTab{Index: idx, Host: m[2], Title: m[3]})
	}
	return tabs
}

// parseMergeCategories extracts the quoted category names of a merge prompt.
func parseMergeCategories(prompt string) []string {
	var names []string
	for _, m := range mergeCatLine.FindAllStringSubmatch(prompt, -1) {
		names = append(names, m[1])
	}
	return names
}

// responseText concatenates the `response` fields of an Ollama /api/generate body, which is one
// JSON object when not streamed and NDJSON lines when streamed.
func responseText(body []byte) string {
	var sb strings.Builder
	for _, line := range bytes.Split(body, []byte("\n")) {
		var obj struct {
			Response string `json:"response"`
		}
		if json.Unmarshal(bytes.TrimSpace(line), &obj) == nil {
			sb.WriteString(obj.Response)
		}
	}
	return sb.String()
}

// attachAnswer parses the model's JSON object text onto the request: tab groups by prompt
// index for classifications, the rename map for merges. Non-string values are stringified.
func attachAnswer(req *proxyRequest, text string) {
	req.Response = text
	var parsed map[string]any
	if json.Unmarshal([]byte(text), &parsed) != nil {
		return
	}
	switch {
	case req.isClassification():
		for i := range req.Tabs {
			if v, ok := parsed[strconv.Itoa(req.Tabs[i].Index)]; ok {
				req.Tabs[i].Group = fmt.Sprint(v)
			}
		}
	case req.Kind == kindMerge:
		req.MergeMap = map[string]string{}
		for k, v := range parsed {
			req.MergeMap[k] = fmt.Sprint(v)
		}
	}
}

// ollamaProxy is a recording reverse proxy in front of a real Ollama daemon. It forwards every
// request unchanged (streams included) and logs each /api/generate prompt and answer.
type ollamaProxy struct {
	upstream *url.URL
	ln       net.Listener
	srv      *http.Server
	client   *http.Client

	mu          sync.Mutex
	requests    []proxyRequest
	inFlight    int
	maxInFlight int
	classifyNo  int
	gates       map[int]chan struct{}
	waiting     map[int]bool
}

// startOllamaProxy listens on a free 127.0.0.1 port and forwards to upstream until Close.
func startOllamaProxy(upstream string) (*ollamaProxy, error) {
	target, err := url.Parse(upstream)
	if err != nil {
		return nil, fmt.Errorf("parse ollama upstream: %w", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen ollama proxy: %w", err)
	}
	p := &ollamaProxy{upstream: target, ln: ln, client: &http.Client{}, gates: map[int]chan struct{}{}, waiting: map[int]bool{}}
	passthrough := httputil.NewSingleHostReverseProxy(target)
	passthrough.FlushInterval = -1
	mux := http.NewServeMux()
	mux.Handle("/", passthrough)
	mux.HandleFunc("POST /api/generate", p.handleGenerate)
	p.srv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = p.srv.Serve(ln) }()
	return p, nil
}

func (p *ollamaProxy) URL() string { return "http://" + p.ln.Addr().String() }

func (p *ollamaProxy) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), proxyShutdownWait)
	defer cancel()
	_ = p.srv.Shutdown(ctx)
	_ = p.srv.Close()
}

// Requests returns a snapshot of the recorded generate calls in arrival order.
func (p *ollamaProxy) Requests() []proxyRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]proxyRequest(nil), p.requests...)
}

// MaxInFlight is the highest number of generate calls that were open at once.
func (p *ollamaProxy) MaxInFlight() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.maxInFlight
}

// Hold parks classification number n before it reaches Ollama until release is called, which
// lets a scenario screenshot the wand mid-run. Register it before triggering the sort.
func (p *ollamaProxy) Hold(n int) (release func()) {
	ch := make(chan struct{})
	p.mu.Lock()
	p.gates[n] = ch
	p.mu.Unlock()
	var once sync.Once
	return func() { once.Do(func() { close(ch) }) }
}

// Waiting reports whether classification n has arrived and is parked on its Hold gate.
func (p *ollamaProxy) Waiting(n int) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.waiting[n]
}

func (p *ollamaProxy) handleGenerate(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, proxyMaxBody))
	if err != nil {
		http.Error(w, "read body: "+err.Error(), http.StatusBadRequest)
		return
	}
	var body struct {
		Prompt string `json:"prompt"`
		Stream bool   `json:"stream"`
	}
	_ = json.Unmarshal(raw, &body)
	req := proxyRequest{Kind: classifyPrompt(body.Prompt), Streamed: body.Stream}
	if req.isClassification() {
		req.Tabs = parsePromptTabs(body.Prompt)
	} else if req.Kind == kindMerge {
		req.Categories = parseMergeCategories(body.Prompt)
	}
	idx, gate, classify := p.begin(req)
	defer p.end()
	if gate != nil && !p.awaitGate(r.Context(), gate, classify) {
		return
	}
	start := time.Now()
	status, reply, ferr := p.forward(w, r, raw)
	p.finish(idx, status, reply, ferr, time.Since(start))
}

func (p *ollamaProxy) awaitGate(ctx context.Context, gate chan struct{}, n int) bool {
	defer func() {
		p.mu.Lock()
		delete(p.waiting, n)
		p.mu.Unlock()
	}()
	select {
	case <-gate:
		return true
	case <-ctx.Done():
		return false
	case <-time.After(proxyHoldMaxWait):
		return true
	}
}

// forward replays the request upstream and streams the reply to the client chunk by chunk,
// flushing as it goes while keeping a copy for the log.
func (p *ollamaProxy) forward(w http.ResponseWriter, r *http.Request, raw []byte) (int, []byte, error) {
	target := *p.upstream
	target.Path = r.URL.Path
	out, err := http.NewRequestWithContext(r.Context(), http.MethodPost, target.String(), bytes.NewReader(raw))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return http.StatusBadGateway, nil, err
	}
	out.Header = r.Header.Clone()
	out.Header.Del("Accept-Encoding") // keep the logged copy uncompressed
	resp, err := p.client.Do(out)
	if err != nil {
		http.Error(w, "upstream: "+err.Error(), http.StatusBadGateway)
		return http.StatusBadGateway, nil, err
	}
	defer resp.Body.Close()
	for k, vs := range resp.Header {
		w.Header()[k] = vs
	}
	w.WriteHeader(resp.StatusCode)
	flusher, _ := w.(http.Flusher)
	var logged bytes.Buffer
	buf := make([]byte, 4096)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			logged.Write(buf[:n])
			_, _ = w.Write(buf[:n])
			if flusher != nil {
				flusher.Flush()
			}
		}
		if rerr != nil {
			if rerr == io.EOF {
				rerr = nil
			}
			return resp.StatusCode, logged.Bytes(), rerr
		}
	}
}

// begin records the request and returns its slice index, any registered Hold gate, and its
// classification number.
func (p *ollamaProxy) begin(req proxyRequest) (int, chan struct{}, int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	req.Seq = len(p.requests) + 1
	if req.isClassification() {
		p.classifyNo++
		req.Classify = p.classifyNo
	}
	p.requests = append(p.requests, req)
	p.inFlight++
	p.maxInFlight = max(p.maxInFlight, p.inFlight)
	gate := p.gates[req.Classify]
	if gate != nil && req.Classify > 0 {
		p.waiting[req.Classify] = true
	}
	return len(p.requests) - 1, gate, req.Classify
}

func (p *ollamaProxy) end() {
	p.mu.Lock()
	p.inFlight--
	p.mu.Unlock()
}

func (p *ollamaProxy) finish(idx, status int, reply []byte, err error, elapsed time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	req := &p.requests[idx]
	req.Status = status
	req.ElapsedMs = elapsed.Milliseconds()
	if err != nil {
		req.Error = err.Error()
	}
	attachAnswer(req, responseText(reply))
}
