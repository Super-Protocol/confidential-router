package config_test

import (
	"strings"
	"testing"
	"time"

	"github.com/Super-Protocol/confidential-router/apps/gatekeeper/pkg/config"
)

// `responseHeaderTimeout` is the one tuning knob that is not about verdicts: it
// bounds how long a proxied request waits for the upstream's response headers,
// and it became a knob because five minutes of it was an undeclared ceiling on a
// synchronous answer (SUP-1143). router-api derives the rendered value from the
// same three numbers as its own transcription deadline, so the sidecar is no
// longer the hop that gives up first.

func TestResponseHeaderTimeoutResolvesLikeEveryOtherKnob(t *testing.T) {
	path := writeConfig(t, baseConfig+`    responseHeaderTimeout: 9m
`)

	cfg, err := config.Load(config.Options{Path: path, Environ: []string{}})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	// The endpoint that sets it gets its own value; the one that does not keeps
	// the built-in, which this change leaves exactly where it was.
	qwen, _ := cfg.Endpoint("qwen")
	if got, want := cfg.Tuning(qwen).ResponseHeaderTimeout, 9*time.Minute; got != want {
		t.Errorf("qwen responseHeaderTimeout = %s, want %s (from the endpoint)", got, want)
	}
	llama, _ := cfg.Endpoint("llama")
	if got, want := cfg.Tuning(llama).ResponseHeaderTimeout, config.DefaultResponseHeaderTimeout; got != want {
		t.Errorf("llama responseHeaderTimeout = %s, want the built-in %s", got, want)
	}
	if config.DefaultResponseHeaderTimeout != 5*time.Minute {
		t.Errorf("the built-in moved to %s; it is what every deployment that retunes nothing keeps",
			config.DefaultResponseHeaderTimeout)
	}
}

func TestResponseHeaderTimeoutFromDefaultsAndTheEnvironment(t *testing.T) {
	path := writeConfig(t, strings.Replace(baseConfig,
		"defaults:\n  reattestInterval: 10m",
		"defaults:\n  responseHeaderTimeout: 7m\n  reattestInterval: 10m", 1))

	cfg, err := config.Load(config.Options{
		Path:    path,
		Environ: []string{"CR_GATEKEEPER_ENDPOINT_QWEN_RESPONSE_HEADER_TIMEOUT=12m"},
	})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	llama, _ := cfg.Endpoint("llama")
	if got, want := cfg.Tuning(llama).ResponseHeaderTimeout, 7*time.Minute; got != want {
		t.Errorf("llama responseHeaderTimeout = %s, want %s (from defaults:)", got, want)
	}
	qwen, _ := cfg.Endpoint("qwen")
	if got, want := cfg.Tuning(qwen).ResponseHeaderTimeout, 12*time.Minute; got != want {
		t.Errorf("qwen responseHeaderTimeout = %s, want %s (per-endpoint env)", got, want)
	}
}

func TestResponseHeaderTimeoutMustBePositive(t *testing.T) {
	// Zero would mean "no deadline at all" to net/http, which is not what an
	// operator writing `0s` means by it — and the file is the one place this is
	// still catchable before a request hangs forever.
	path := writeConfig(t, baseConfig+`    responseHeaderTimeout: 0s
`)

	_, err := config.Load(config.Options{Path: path, Environ: []string{}})
	if err == nil {
		t.Fatal("Load accepted responseHeaderTimeout: 0s")
	}
	if !strings.Contains(err.Error(), "responseHeaderTimeout") {
		t.Errorf("err = %v, want it to name the field", err)
	}
}
