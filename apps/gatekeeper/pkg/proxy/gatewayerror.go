package proxy

import (
	"io"
	"net/http"
	"strconv"
	"strings"
)

// The 5xx a hop in front of the router answers for it, given a body a client
// can read (SUP-1178).
//
// The router's own vocabulary on `/v1` is an OpenAI-shaped envelope — every
// refusal on every route carries `error.code`, and `docs/contracts/router-api.md`
// is what a client is written against. That envelope only exists once a request
// reaches `router-api`. A hop in front of it that answers instead — the Swarm
// gateway, an ingress, a load balancer — answers in its own vocabulary, which
// for the nginx family is 163 bytes of `text/html` ending in the server's
// version string. A client parsing `error.code` gets a parse failure, and the
// user is left with "Bad Gateway" and nothing to quote.
//
// It is not hypothetical. Three of 97 production agent turns ended that way
// (SUP-455, 2026-10-20), and `POST /v1/audio/transcriptions` ended that way
// again on 2026-12-21 (SUP-1178): `502`, `text/html`, `openresty/1.29.2.2`, no
// router headers and no generation row, because the request never arrived.
// swarm-cloud answers the same complaint at the gateway (SUP-766), which fixes
// it for a deployment whose gateway carries that change; this fixes it for every
// client that goes through a gatekeeper, whatever the deployment runs in front
// of its router.
//
// **Only the body changes.** SUP-326 is the rule this works inside: a status
// the upstream *answered* is the upstream's, forwarded verbatim, because
// restating someone else's refusal in the gatekeeper's vocabulary turns a `401`
// nobody should retry into a 5xx every SDK does. The carve-out here is narrow
// and keeps that rule's substance: the status is untouched, every header a
// client acts on is untouched, and a body that is *already* an API envelope is
// forwarded byte for byte — whoever wrote it said it better. What is replaced is
// a body that no API wrote, which is the one case where there is nothing of the
// upstream's own to lose.
//
// A request is never sent again on this path. The gatekeeper cannot know
// whether the router received it, so a replay could run a second generation the
// caller pays for; `replayingTransport` replays only what provably never left
// (SUP-289), and a complete HTTP response is not that.

// UpstreamErrorHeader names the hop that rendered the body, so a client — or
// whoever reads a wire recording later — can tell this envelope from one the
// router wrote. Its value is the status it was rendered for.
//
// Deliberately parallel to the `X-Swarm-Gateway-Error` the Swarm gateway sets
// for the same reason (SUP-766): either header on a response means "nothing
// behind this hop answered".
const UpstreamErrorHeader = "X-Gatekeeper-Upstream-Error"

// codeGatewayUnavailable is the Swarm gateway's own code for this, reused on
// purpose: a client that learned to read one hop's envelope reads both.
const codeGatewayUnavailable = "gateway_unavailable"

// The envelopes, as literals. Constant strings rather than an encode, because
// the request they answer is already failing.
//
// **Two of them, and the difference is what a client is told to do next.** A
// `502` or `503` is a hop that could not get the request to what is behind it:
// nothing was generated, nothing was metered, and sending it again is the right
// move — SUP-455 replayed seven of them and all seven succeeded in under three
// seconds. A `504` is the opposite shape. The hop *delivered* the request and
// then stopped waiting for the answer, so the router may be transcribing or
// generating right now and will meter the row when it finishes
// (`gateway.service.ts` closes a non-streamed generation whether or not anyone
// is left to read it). Telling that caller to retry would buy them a second
// generation at their own expense, which is the whole reason nothing on this
// path is replayed automatically.
//
// `error.type` is `upstream_error` in both, and must stay something other than
// `gatekeeper_error` — this binary's vocabulary for its *own* answers
// (`writeDenial`, `upstreamFailed`). The same binary runs as the router's egress
// sidecar, where `router-api` reads a 503's `error.type` to tell a fail-closed
// attestation denial, which must never be retried, from a model's own 503, which
// may be (`isGatekeeperDenial`, `apps/router-api/src/app/api/v1/upstream-fetch.ts`).
// Claiming the gatekeeper's own vocabulary for a page some gateway wrote would
// make every reshaped 503 look like a denial and stop the retry SUP-917 bought.
// Nothing here is the gatekeeper's own answer anyway: the status came from the
// hop, and only the body is ours.
const (
	gatewayUnreachableBody = `{"error":{"message":"A hop in front of the confidential router answered this ` +
		`request instead of the router itself, and gave no reason a client can read. The request did not reach ` +
		`the router, so nothing was generated or charged for. Sending it again is usually all that is needed.",` +
		`"type":"upstream_error","code":"` + codeGatewayUnavailable + `"}}`

	gatewayTimeoutBody = `{"error":{"message":"A hop in front of the confidential router gave up waiting for ` +
		`this request and answered instead of the router itself, with no reason a client can read. The router ` +
		`may still be working on it, so check your Logs before sending it again — a retry can be charged as a ` +
		`second request.","type":"upstream_error","code":"` + codeGatewayTimeout + `"}}`
)

// codeGatewayTimeout separates the two in machine-readable form, so a client
// deciding whether to retry does not have to read the prose to find out which
// shape it got.
const codeGatewayTimeout = "gateway_timeout"

// gatewayStatuses are the three a hop in front of the router produces when it
// could not get an answer out of what is behind it: the connection closed, reset
// or was refused (502), there was no peer to try (503), it gave up waiting
// (504). The same three swarm-cloud's gateway renders for (SUP-766), mapped to
// the body that is true of each.
//
// Nothing below 500 is here. A 4xx is somebody reading the request and refusing
// it, which is a statement about the request and belongs to whoever made it; and
// `500` is an application that read the request and failed on it, whose own body
// is the better message.
var gatewayStatuses = map[int]string{
	http.StatusBadGateway:         gatewayUnreachableBody,
	http.StatusServiceUnavailable: gatewayUnreachableBody,
	http.StatusGatewayTimeout:     gatewayTimeoutBody,
}

// reshapeGatewayError replaces the body of a 5xx that no API envelope was
// written for, and leaves everything else alone.
func (e *endpoint) reshapeGatewayError(resp *http.Response) {
	body, ok := gatewayRendered(resp)
	if !ok {
		return
	}
	// Often the only record of this request anywhere. A 502 or 503 never
	// reached the router, so no generation row was written for it; without this
	// line a user reporting "Bad Gateway" has nothing to bring, and neither has
	// anyone reading the gatekeeper's log afterwards.
	e.sup.log("warn", e.name, "a hop in front of the router answered "+strconv.Itoa(resp.StatusCode)+
		" for "+resp.Request.Method+" "+loggablePath(resp.Request.URL.Path)+
		" with no error envelope; answering the client with one instead")

	_ = resp.Body.Close()
	resp.Body = io.NopCloser(strings.NewReader(body))
	resp.ContentLength = int64(len(body))
	resp.Header.Set("Content-Type", "application/json")
	resp.Header.Set("Content-Length", strconv.Itoa(len(body)))
	// The discarded body's framing, not ours: a page that arrived gzipped or
	// chunked would otherwise describe the replacement, which is neither.
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	resp.Uncompressed = false
	resp.Header.Set("Cache-Control", "no-store")
	resp.Header.Set(UpstreamErrorHeader, strconv.Itoa(resp.StatusCode))
}

// loggablePath renders a client-controlled path as one quoted token.
//
// The first log line in this package to carry anything the client chose, and
// `gatekeeper run` writes one newline-terminated line per event
// (`pkg/cli/cmd_run.go`), so an unquoted path containing `%0A` would forge
// entries. `strconv.Quote` escapes the control characters and invalid UTF-8 a
// slice can leave behind; the cap bounds a path from filling the log.
func loggablePath(path string) string {
	const maxPathChars = 120
	if len(path) > maxPathChars {
		return strconv.Quote(path[:maxPathChars]) + "…"
	}
	return strconv.Quote(path)
}

// gatewayRendered reports whether resp is one of [gatewayStatuses] carrying a
// body no API wrote, answered to a client that reads JSON — and if so, which
// envelope belongs to it.
func gatewayRendered(resp *http.Response) (string, bool) {
	body, ours := gatewayStatuses[resp.StatusCode]
	if !ours {
		return "", false
	}
	if isJSON(resp.Header.Get("Content-Type")) {
		// An envelope already: the router's own, or the gateway's since SUP-766,
		// or an in-cluster application's. Whoever wrote it knows more about this
		// failure than the gatekeeper does.
		return "", false
	}
	if !wantsJSON(resp.Request) {
		return "", false
	}
	return body, true
}

// wantsJSON reports whether this request came from something that reads JSON
// rather than renders HTML.
//
// Negotiated on the request, deliberately — the same rule, and the same four
// tests in the same order, as the Swarm gateway applies one hop up (SUP-766).
// One hostname serves both an API and a console, and a browser asking for a page
// is better served by the page nginx already wrote than by an envelope it will
// render as raw text.
//
// `text/event-stream` counts because a streamed completion that fails before its
// first token fails here, with the client still waiting for SSE frames. The
// `/v1/` prefix is what catches the clients that send no usable `Accept` at all
// — `*/*` or nothing, which is most curl scripts, several SDKs, and the
// `multipart/form-data` upload of `POST /v1/audio/transcriptions` that SUP-1178
// was found on.
func wantsJSON(r *http.Request) bool {
	if r == nil {
		return false
	}
	accept := r.Header.Get("Accept")
	if isJSON(accept) || strings.Contains(strings.ToLower(accept), "text/event-stream") {
		return true
	}
	if isJSON(r.Header.Get("Content-Type")) {
		return true
	}
	return strings.HasPrefix(r.URL.Path, "/v1/")
}

// isJSON reports whether a header value names JSON — in any of the spellings an
// error body actually arrives in.
//
// The structured suffix is the one worth spelling out: `application/problem+json`
// (RFC 9457) and `application/vnd.api+json` are envelopes their author wrote and
// the client can read, so replacing one would break this file's own rule. A
// substring test for `application/json` — which is all the Swarm gateway's Lua
// does one hop up — would miss both and throw the body away.
//
// Comma-separated because the same predicate reads `Accept`, where a client
// lists several.
func isJSON(header string) bool {
	for part := range strings.SplitSeq(strings.ToLower(header), ",") {
		media, _, _ := strings.Cut(part, ";")
		media = strings.TrimSpace(media)
		if media == "application/json" || strings.HasSuffix(media, "+json") {
			return true
		}
	}
	return false
}
