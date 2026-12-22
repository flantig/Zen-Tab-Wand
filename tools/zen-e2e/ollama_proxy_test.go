package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const unifiedPrompt = `Sort the browser tabs below into existing groups or clean new topic groups.

Existing groups:
- Bookmarked

Tabs:
0. blog.localhost - "Python docs: logging cookbook"
   Summary: "[type: article] a cookbook"
1. docs.localhost - "Rust docs: iterator adaptors"

Output ONLY a JSON object mapping each tab number (as a string key) to the chosen group name or "skipped".`

const mergePrompt = `Review the proposed browser tab categories below. Consolidate synonymous or overlapping topics.

Categories to review:
- "Python Docs" (2 tabs) - blog.localhost: Python docs: logging cookbook; docs.localhost: Python docs: pathlib
- "Python Tutorials" (1 tab) - learn.localhost: Python tutorial: testing

Rules:
- Merge synonymous or overlapping categories under one concrete 1 to 2 word subject noun in Title Case.`

func TestClassifyPromptKinds(t *testing.T) {
	cases := map[string]string{
		"Categorize each browser tab into one of the existing groups below.": kindExisting,
		unifiedPrompt: kindUnified,
		"Look at all these browser tabs and group them": kindFresh,
		mergePrompt: kindMerge,
		"Assign each candidate title chip below to a category": kindTitle,
		"  ":             kindWarmup,
		"Tell me a joke": kindUnknown,
	}
	for prompt, want := range cases {
		if got := classifyPrompt(prompt); got != want {
			t.Errorf("classifyPrompt(%.30q) = %q, want %q", prompt, got, want)
		}
	}
}

func TestParsePromptTabsAndCategories(t *testing.T) {
	tabs := parsePromptTabs(unifiedPrompt)
	if len(tabs) != 2 || tabs[0].Index != 0 || tabs[0].Host != "blog.localhost" || tabs[1].Title != "Rust docs: iterator adaptors" {
		t.Fatalf("tabs = %+v (Summary lines must not parse as tabs)", tabs)
	}
	if got := parseMergeCategories(mergePrompt); strings.Join(got, "|") != "Python Docs|Python Tutorials" {
		t.Fatalf("categories = %v", got)
	}
}

func TestResponseTextJoinsStreamAndPlainBodies(t *testing.T) {
	stream := []byte("{\"response\":\"{\\\"0\\\":\\\"A\\\",\",\"done\":false}\n{\"response\":\"\\\"1\\\":\\\"B\\\"}\",\"done\":false}\n{\"response\":\"\",\"done\":true}\n")
	plain := []byte(`{"response":"{\"0\":\"A\",\"1\":\"B\"}","done":true}`)
	if a, b := responseText(stream), responseText(plain); a != b || a != `{"0":"A","1":"B"}` {
		t.Fatalf("stream=%q plain=%q", a, b)
	}
}

// fakeOllama is a tiny upstream used only to test the proxy: NDJSON in two chunks for
// stream=true, one JSON body otherwise, and a fixed /api/tags.
func fakeOllama(hits *atomic.Int32) *httptest.Server {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/tags", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `{"models":[{"name":"m:1"}]}`) })
	mux.HandleFunc("/api/generate", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		raw, _ := io.ReadAll(r.Body)
		answer := []string{`{"0":"Python","`, `1":"Rust"}`}
		if strings.Contains(string(raw), "Review the proposed") {
			answer = []string{`{"Python Docs":"Python",`, `"Python Tutorials":"Python"}`}
		}
		if !strings.Contains(string(raw), `"stream":true`) {
			fmt.Fprintf(w, `{"response":%q,"done":true}`, strings.Join(answer, ""))
			return
		}
		for _, chunk := range answer {
			fmt.Fprintf(w, "{\"response\":%q,\"done\":false}\n", chunk)
			w.(http.Flusher).Flush()
		}
		fmt.Fprint(w, `{"response":"","done":true}`+"\n")
	})
	return httptest.NewServer(mux)
}

func post(t *testing.T, url, prompt string, stream bool) string {
	t.Helper()
	body := fmt.Sprintf(`{"model":"m:1","prompt":%q,"stream":%v}`, prompt, stream)
	resp, err := http.Post(url+"/api/generate", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return string(out)
}

func TestProxyForwardsStreamAndRecordsAnswers(t *testing.T) {
	var hits atomic.Int32
	up := fakeOllama(&hits)
	defer up.Close()
	p, err := startOllamaProxy(up.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	got := post(t, p.URL(), unifiedPrompt, true)
	if responseText([]byte(got)) != `{"0":"Python","1":"Rust"}` {
		t.Fatalf("client saw %q", got)
	}
	post(t, p.URL(), mergePrompt, false)

	reqs := p.Requests()
	if len(reqs) != 2 || reqs[0].Kind != kindUnified || reqs[0].Classify != 1 || !reqs[0].Streamed || reqs[1].Kind != kindMerge || reqs[1].Classify != 0 {
		t.Fatalf("requests = %+v", reqs)
	}
	if reqs[0].Tabs[0].Group != "Python" || reqs[0].Tabs[1].Group != "Rust" || reqs[0].Status != 200 {
		t.Fatalf("answers not attached: %+v", reqs[0])
	}
	if reqs[1].MergeMap["Python Tutorials"] != "Python" || len(reqs[1].Categories) != 2 {
		t.Fatalf("merge not recorded: %+v", reqs[1])
	}
	if p.MaxInFlight() != 1 {
		t.Fatalf("max in flight = %d", p.MaxInFlight())
	}
}

func TestProxyPassesThroughOtherPaths(t *testing.T) {
	var hits atomic.Int32
	up := fakeOllama(&hits)
	defer up.Close()
	p, _ := startOllamaProxy(up.URL)
	defer p.Close()
	resp, err := http.Get(p.URL() + "/api/tags")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), `"m:1"`) || len(p.Requests()) != 0 {
		t.Fatalf("tags body %q, recorded %d generate requests", body, len(p.Requests()))
	}
}

func TestProxyHoldParksRequestBeforeUpstream(t *testing.T) {
	var hits atomic.Int32
	up := fakeOllama(&hits)
	defer up.Close()
	p, _ := startOllamaProxy(up.URL)
	defer p.Close()
	release := p.Hold(1)
	done := make(chan string, 1)
	go func() { done <- post(t, p.URL(), unifiedPrompt, true) }()
	deadline := time.Now().Add(5 * time.Second)
	for !p.Waiting(1) {
		if time.Now().After(deadline) {
			t.Fatal("request never reached the hold gate")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if hits.Load() != 0 {
		t.Fatal("held request already reached upstream")
	}
	release()
	if got := <-done; !strings.Contains(got, "Python") || p.Waiting(1) {
		t.Fatalf("released reply %q, waiting=%v", got, p.Waiting(1))
	}
}
