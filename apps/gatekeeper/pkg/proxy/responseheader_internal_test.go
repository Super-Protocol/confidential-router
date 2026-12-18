package proxy

import (
	"testing"
	"time"

	"github.com/Super-Protocol/confidential-router/apps/gatekeeper/pkg/config"
)

// The response-header deadline used to be a package constant, and five minutes
// of it was an undeclared ceiling on how long an upstream may take to answer
// (SUP-1143). A synchronous transcription flushes its headers with the finished
// transcript, so the sidecar — not the router and not the ingress — was the hop
// that gave up first, and the caller read a `502` about a backend that was still
// decoding. These two cases pin the knob that replaced it.

func TestPoolTakesItsResponseHeaderDeadlineFromTheEndpoint(t *testing.T) {
	p := newPool("router.example.test", 443, nil, 11*time.Minute)

	if got, want := p.transport.ResponseHeaderTimeout, 11*time.Minute; got != want {
		t.Errorf("ResponseHeaderTimeout = %s, want %s", got, want)
	}
}

func TestPoolFallsBackToTheBuiltInResponseHeaderDeadline(t *testing.T) {
	// Zero is what every endpoint that configures nothing resolves to, and the
	// built-in has to stay what it always was: this change must not shorten or
	// lengthen a deployment nobody retuned.
	for _, unset := range []time.Duration{0, -1} {
		p := newPool("router.example.test", 443, nil, unset)

		if got, want := p.transport.ResponseHeaderTimeout, config.DefaultResponseHeaderTimeout; got != want {
			t.Errorf("ResponseHeaderTimeout for %s = %s, want the built-in %s", unset, got, want)
		}
	}
}
