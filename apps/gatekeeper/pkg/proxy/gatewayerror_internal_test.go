package proxy

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

// The negotiation rule on its own, case by case. The end-to-end behaviour is
// `proxy_test.go`; this is here because the rule has four tests in it and only
// one of them — the `/v1/` prefix — is exercised by the request SUP-1178 was
// found on.
func TestWantsJSON(t *testing.T) {
	for _, tc := range []struct {
		name        string
		path        string
		accept      string
		contentType string
		want        bool
	}{
		{name: "an SDK asking for JSON", path: "/", accept: "application/json", want: true},
		{name: "a stream waiting for its first frame", path: "/", accept: "text/event-stream", want: true},
		{name: "a JSON body with no Accept", path: "/", contentType: "application/json; charset=utf-8", want: true},
		{name: "curl with no usable Accept on /v1", path: "/v1/audio/transcriptions", accept: "*/*", want: true},
		{name: "a multipart upload on /v1", path: "/v1/audio/transcriptions",
			contentType: "multipart/form-data; boundary=x", want: true},
		{name: "a browser on the console", path: "/keys", accept: "text/html,application/xhtml+xml", want: false},
		{name: "a browser at the root", path: "/", want: false},
		// `/v1` without the slash is not the API surface: `docs/contracts/router-api.md`
		// has no such route, and matching it would catch a console page named for it.
		{name: "a path that merely starts with v1", path: "/v1beta/models", accept: "*/*", want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, tc.path, nil)
			if tc.accept != "" {
				r.Header.Set("Accept", tc.accept)
			}
			if tc.contentType != "" {
				r.Header.Set("Content-Type", tc.contentType)
			}
			if got := wantsJSON(r); got != tc.want {
				t.Errorf("wantsJSON = %v, want %v", got, tc.want)
			}
		})
	}

	// ModifyResponse always has a request, but nothing in the type system says
	// so and the answer for "no request" is the conservative one.
	if wantsJSON(nil) {
		t.Error("wantsJSON(nil) = true, want false")
	}
}

// A `Content-Type` naming JSON is an envelope whoever wrote it owns, parameters
// and casing notwithstanding.
func TestGatewayRenderedReadsTheContentType(t *testing.T) {
	for _, tc := range []struct {
		contentType string
		want        bool
	}{
		{contentType: "text/html", want: true},
		{contentType: "", want: true},
		{contentType: "text/plain; charset=utf-8", want: true},
		{contentType: "application/json", want: false},
		{contentType: "Application/JSON; charset=utf-8", want: false},
		// An envelope its author wrote in a structured JSON media type is still
		// an envelope: replacing it would break this file's own rule.
		{contentType: "application/problem+json", want: false},
		{contentType: "application/vnd.api+json; charset=utf-8", want: false},
	} {
		t.Run(tc.contentType, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
			resp := &http.Response{
				StatusCode: http.StatusBadGateway,
				Header:     http.Header{"Content-Type": []string{tc.contentType}},
				Request:    r,
			}
			if _, got := gatewayRendered(resp); got != tc.want {
				t.Errorf("gatewayRendered(%q) = %v, want %v", tc.contentType, got, tc.want)
			}
		})
	}
}

// The envelope must not claim the gatekeeper's own vocabulary. `router-api`
// reads `error.type == "gatekeeper_error"` off a 503 to recognise the egress
// sidecar's fail-closed denial and refuse to retry it; this binary is that
// sidecar, so a reshaped gateway page carrying that type would stop the retry
// SUP-917 measured — 3 of 3 immediate replays succeeding in under 2.5 s — on
// every 503 some gateway rendered an HTML page for.
func TestTheEnvelopesAreNotGatekeeperDenials(t *testing.T) {
	for status, want := range map[int]string{
		http.StatusBadGateway:         codeGatewayUnavailable,
		http.StatusServiceUnavailable: codeGatewayUnavailable,
		http.StatusGatewayTimeout:     codeGatewayTimeout,
	} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			var body struct {
				Error struct {
					Message string `json:"message"`
					Type    string `json:"type"`
					Code    string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal([]byte(gatewayStatuses[status]), &body); err != nil {
				t.Fatalf("the envelope is not JSON: %v", err)
			}
			if body.Error.Type == "gatekeeper_error" {
				t.Error(`error.type = "gatekeeper_error": ` +
					"router-api reads that as an attestation denial and stops retrying")
			}
			if body.Error.Type != "upstream_error" {
				t.Errorf("error.type = %q, want the Swarm gateway's own (SUP-766)", body.Error.Type)
			}
			if body.Error.Code != want {
				t.Errorf("error.code = %q, want %q", body.Error.Code, want)
			}
			// Nothing in these sentences may read as a context overflow:
			// `upstreamFailureOf` matches that wording on an unstructured body
			// whatever status carried it, and would turn this into a 400.
			for _, phrase := range []string{"context length", "maximum context", "too many tokens"} {
				if strings.Contains(strings.ToLower(body.Error.Message), phrase) {
					t.Errorf("the message contains %q, which router-api reads as a context overflow", phrase)
				}
			}
		})
	}

	// The two must differ: a 504 was delivered and may already be metered, so
	// telling that caller to simply retry is the one thing this must not do.
	if gatewayStatuses[http.StatusGatewayTimeout] == gatewayStatuses[http.StatusBadGateway] {
		t.Error("a 504 is answered with the 502 body: it advises a retry a 504 has not earned")
	}
}
