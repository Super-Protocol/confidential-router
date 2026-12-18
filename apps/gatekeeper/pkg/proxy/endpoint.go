package proxy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/Super-Protocol/confidential-router/apps/gatekeeper/pkg/attestation"
	"github.com/Super-Protocol/confidential-router/apps/gatekeeper/pkg/config"
	"github.com/Super-Protocol/confidential-router/apps/gatekeeper/pkg/status"
)

// verdict is one completed verification, reduced to what admission needs.
type verdict struct {
	// Report is the full result, as `gatekeeper status --endpoint` prints it.
	Report *status.Report
	At     time.Time
	// Admitted is the only field that decides whether traffic flows.
	Admitted bool
	Stage    string
	Reason   string
	// Unreachable marks a denial the upstream never answered: the evidence
	// fetch itself failed, so no check ran (SUP-422).
	Unreachable bool
	// Leaf is the TLS certificate the verification observed. Every proxied
	// connection is held to it.
	Leaf string
	// epoch is the configuration this verdict was formed against — see
	// [endpoint.verifierEpoch]. A verdict whose epoch a reload has left behind
	// is neither installed nor reused (SUP-442).
	epoch int
}

// denial renders the verdict as the `stage: reason` pair the 503 body and the
// verdict header carry.
func (v *verdict) denial() (stage, reason string) {
	if v == nil {
		return stageAttesting, "no verification has completed for this endpoint yet"
	}
	stage = v.Stage
	if stage == "" {
		stage = "policy"
	}
	reason = v.Reason
	if reason == "" {
		reason = v.Report.Denied()
	}
	return stage, reason
}

// stageAttesting is the stage reported when the endpoint has no verdict at all
// yet. It is not one of the pipeline's own stages (ADR-003 §1) because no stage
// has run.
const stageAttesting = "attesting"

// forceAttest is the reuse window of a check that must not reuse anything: an
// explicit re-attestation and the background loop both pass it.
const forceAttest = time.Duration(0)

// onDemandRetry is the budget of the re-attestation a refused request triggers
// (ADR-003 §7, SUP-422): a request that meets a denial waits at most this long
// for a fresh verdict, and no new check is started within this of the last one.
//
// It is deliberately short. The point is to catch an upstream that recovered a
// moment ago — the evidence fetch of a healthy one takes milliseconds — without
// letting a burst of refused requests become a burst of handshakes against one
// that has not. It is not free while the upstream is down: a refused dial fails
// in milliseconds, but one that blackholes its traffic hangs inside the check
// until `initialTimeout`, and then every refused request past the window waits
// this long on top of its 503. Two seconds on a request that was going to fail
// anyway buys the next five minutes of them not failing (ADR-003 §7).
const onDemandRetry = 2 * time.Second

// denyBackoffMax is the ceiling of the schedule the background loop falls back
// to while an endpoint is denied: [onDemandRetry], doubling, up to this. The
// doubling is what keeps a deployment denied for a reason only a human can
// clear — an unapproved digest — from re-fetching its evidence every two
// seconds for the rest of the day, while still clearing a transient denial in
// seconds rather than in whole `reattestInterval` windows.
const denyBackoffMax = 30 * time.Second

// endpoint is one configured endpoint at runtime: its listener, its verdict,
// and the two connection pools its traffic can take.
type endpoint struct {
	sup *Supervisor

	name     string
	listen   string
	upstream string
	hostname string
	port     int
	tuning   config.Tuning

	// admittedPool carries traffic covered by a verdict and is pinned to the
	// leaf that verdict observed. openPool carries `failMode: open` traffic
	// that no verdict covers, and is pinned to nothing — there is nothing to
	// pin it to. They never share a connection.
	admittedPool *pool
	openPool     *pool
	admittedRP   *httputil.ReverseProxy
	openRP       *httputil.ReverseProxy

	stats counters
	// flow accounts for bytes as they cross, in both directions.
	flow *flow

	mu      sync.Mutex
	running bool
	// wanted is whether this endpoint is *supposed* to be serving, which is a
	// different question from whether it is. A configuration that names an
	// endpoint wants it served — binding is not a trust decision, the listener
	// admits nothing until a verdict says so (ADR-003 §7) — so it starts true
	// and only [Supervisor.Stop] clears it. The gap between wanted and running
	// is what [Supervisor.reconcile] closes.
	wanted bool
	// generation counts the times this endpoint has been started. A
	// verification that completes after its listener was stopped belongs to the
	// previous generation and is discarded rather than installed.
	generation int
	// verifierEpoch counts the configurations this endpoint has been verified
	// under: [Supervisor.Reload] bumps it for every endpoint that survives the
	// reload. A verification that completes after it was bumped was formed
	// against the trust store and the policy set the reload replaced, so its
	// answer is discarded and asked again rather than installed (SUP-442).
	//
	// It is deliberately not `generation`, whose documented meaning is "the
	// times this endpoint has been started" — a reload that keeps a listener
	// running starts nothing, and overloading the field would make every
	// generation guard say something it does not mean.
	verifierEpoch int
	bindErr       string
	// serveErr is why the listener died on its own: Serve returned something
	// other than the shutdown sentinel. Separate from bindErr because the two
	// say different things to an operator — "the address was taken" against
	// "the socket we held went away" — and because a bind that then succeeds
	// has to clear both.
	serveErr string
	listener net.Listener
	server   *http.Server
	cancel   context.CancelFunc
	loopDone chan struct{}
	// serveDone is closed when this generation's Serve goroutine has returned,
	// and with it released the socket: [http.Server.Shutdown] only closes the
	// listeners Serve has already registered, so a stop that lands in the
	// window between `go server.Serve(listener)` and that registration closes
	// nothing itself and leaves the address bound until the goroutine runs.
	// Waiting on it is what makes "stopped" mean the port is free (SUP-704).
	serveDone chan struct{}

	verdict *verdict
	// firstVerdict is closed once the first verification has finished, whatever
	// it decided. The very first request waits on it (ADR-003 §7).
	firstVerdict chan struct{}
	lastAttestAt time.Time
	nextAttestAt time.Time

	// attesting and attestDone are the single-flight guard: concurrent callers
	// join the verification already running instead of starting another.
	attesting  bool
	attestDone chan struct{}
	// attestEpoch is the epoch the verification in flight was formed against,
	// so a caller joining it can tell in advance that its answer is already
	// destined to be discarded and ask the question itself instead.
	attestEpoch int
}

func newEndpoint(sup *Supervisor, spec config.Endpoint, tuning config.Tuning) (*endpoint, error) {
	hostname, port, err := splitUpstream(spec.Upstream)
	if err != nil {
		return nil, fmt.Errorf("endpoint %q: %w", spec.Name, err)
	}
	ep := &endpoint{
		sup:          sup,
		name:         spec.Name,
		listen:       spec.Listen,
		upstream:     spec.Upstream,
		hostname:     hostname,
		port:         port,
		tuning:       tuning,
		admittedPool: newAdmittedPool(hostname, port, sup.opts.Dial, tuning.ResponseHeaderTimeout),
		openPool:     newPool(hostname, port, sup.opts.Dial, tuning.ResponseHeaderTimeout),
		firstVerdict: make(chan struct{}),
		wanted:       true,
	}
	ep.flow = &flow{
		stats: &ep.stats,
		in:    sup.metrics.bytes.WithLabelValues(spec.Name, "in"),
		out:   sup.metrics.bytes.WithLabelValues(spec.Name, "out"),
	}
	sup.metrics.initialise(spec.Name)
	ep.admittedRP = ep.newReverseProxy(ep.admittedPool)
	ep.openRP = ep.newReverseProxy(ep.openPool)
	return ep, nil
}

// splitUpstream reduces an `https://host[:port]` upstream to the host the
// evidence is published for and the port to reach it on.
func splitUpstream(raw string) (hostname string, port int, err error) {
	parsed, err := url.Parse(strings.TrimSuffix(raw, "/"))
	if err != nil {
		return "", 0, fmt.Errorf("upstream %q: %w", raw, err)
	}
	if parsed.Scheme != "https" || parsed.Hostname() == "" {
		return "", 0, fmt.Errorf("upstream %q must be an https:// URL", raw)
	}
	port = 443
	if p := parsed.Port(); p != "" {
		if port, err = net.LookupPort("tcp", p); err != nil {
			return "", 0, fmt.Errorf("upstream %q: %w", raw, err)
		}
	}
	return parsed.Hostname(), port, nil
}

// sameSpec reports whether a reloaded endpoint is the one already running, so
// that a SIGHUP that touched an unrelated part of the file does not rebind a
// listener and drop live connections.
func (e *endpoint) sameSpec(spec config.Endpoint, tuning config.Tuning) bool {
	return e.listen == spec.Listen && e.upstream == spec.Upstream && e.tuning == tuning
}

// startRequest is how the two ways into [endpoint.startListener] differ.
type startRequest struct {
	// onlyIfWanted abandons the start when the endpoint is not wanted. It is
	// checked under the same lock the bind takes, which is the whole point:
	// a Stop that lands on a not-running endpoint does nothing but clear the
	// flag, so a check made before the lock would be lost to a pass already in
	// flight and the listener would come back under an operator who stopped it.
	onlyIfWanted bool
	// reportRepeatedBindError logs a bind failure even when the endpoint is
	// already carrying the same one.
	reportRepeatedBindError bool
}

// start binds the listener and begins attesting. It is a no-op when the
// endpoint is already running. Every failure is logged: a caller that asked for
// this endpoint by name — `run` at boot, a reload, the dashboard's start key —
// is owed an answer even when it is the same answer as last time.
//
// It does not make the endpoint wanted. Both callers establish that themselves
// — [Supervisor.Start] before the attempt, [newEndpoint] for a rebuilt one —
// so a successful bind never invents an intent nobody expressed.
func (e *endpoint) start(ctx context.Context) error {
	_, err := e.startListener(ctx, startRequest{reportRepeatedBindError: true})
	return err
}

// retry is start on the reconcile loop's behalf: identical work, except that it
// acts only on intent it did not create, and that a bind failure the endpoint is
// already carrying is not logged again. The loop asks a few times a minute for
// as long as the configuration declares the endpoint, and an address someone
// else holds would otherwise write the same line into the log for ever. The
// reason still reaches an operator — it is on the endpoint, and so in the
// snapshot the console reads.
//
// It reports whether this call is what brought the listener up, so the loop
// counts and logs a recovery rather than a tick.
func (e *endpoint) retry(ctx context.Context) (bool, error) {
	return e.startListener(ctx, startRequest{onlyIfWanted: true})
}

func (e *endpoint) startListener(ctx context.Context, req startRequest) (bool, error) {
	e.mu.Lock()
	if e.running {
		e.mu.Unlock()
		return false, nil
	}
	if req.onlyIfWanted && !e.wanted {
		// An operator's Stop reached this lock first. Nothing to report: not
		// starting an endpoint nobody wants is the loop working.
		e.mu.Unlock()
		return false, nil
	}

	listener, err := net.Listen("tcp", e.listen)
	if err != nil {
		report := req.reportRepeatedBindError || e.bindErr != err.Error()
		e.bindErr = err.Error()
		e.mu.Unlock()
		e.sup.metrics.listening.WithLabelValues(e.name).Set(0)
		if report {
			e.sup.log("error", e.name, "cannot bind "+e.listen+": "+err.Error())
		}
		return false, fmt.Errorf("endpoint %q: %w", e.name, err)
	}

	loopCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	server := &http.Server{
		Handler: e,
		// No write or read deadline: a streamed completion is a legitimate
		// minutes-long response, and a WebSocket outlives any of them. Idle and
		// header timeouts still bound a client that connects and says nothing.
		ReadHeaderTimeout: 30 * time.Second,
		IdleTimeout:       120 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return loopCtx },
	}

	e.running = true
	e.bindErr, e.serveErr = "", ""
	e.generation++
	e.listener, e.server, e.cancel = listener, server, cancel
	e.loopDone = make(chan struct{})
	e.serveDone = make(chan struct{})
	e.stats.reset()
	loopDone, serveDone, generation := e.loopDone, e.serveDone, e.generation
	e.mu.Unlock()

	e.sup.metrics.listening.WithLabelValues(e.name).Set(1)
	e.sup.log("info", e.name, "listening on "+e.listen+" → "+e.upstream)

	go func() {
		// Serve closes the listener on its way out, whatever it returns, so
		// this channel is the moment the address is free.
		defer close(serveDone)
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			e.serveFailed(generation, err)
		}
	}()
	go e.attestLoop(loopCtx, loopDone)
	return true, nil
}

// serveFailed records a listener that died on its own — Serve returned
// something other than the shutdown sentinel — and releases what it held.
//
// Without it the endpoint went on reporting `confidential` with a socket that
// no longer accepted anything: `running` stayed true because only [endpoint.stop]
// ever cleared it, so the one state the dashboard and the console could not
// show was the one where nothing was listening. Marking it stopped is also what
// makes it eligible for [Supervisor.reconcile], which is what brings it back.
//
// The generation guard is the same one a late verdict passes: a Serve that
// returns while a newer listener is already up belongs to a previous
// generation and says nothing about this one.
func (e *endpoint) serveFailed(generation int, err error) {
	e.mu.Lock()
	if !e.running || e.generation != generation {
		e.mu.Unlock()
		return
	}
	cancel, loopDone := e.cancel, e.loopDone
	e.running = false
	e.generation++
	torn := e.generation
	e.serveErr = err.Error()
	// serveDone is this goroutine's own, and Serve has already closed the
	// listener on its way here: cleared, never waited on.
	e.listener, e.server, e.cancel, e.loopDone, e.serveDone = nil, nil, nil, nil, nil
	// Same reasoning as stop(): an endpoint that is not being re-attested must
	// not keep the verdict that admitted traffic.
	e.verdict = nil
	e.firstVerdict = make(chan struct{})
	e.lastAttestAt, e.nextAttestAt = time.Time{}, time.Time{}
	e.mu.Unlock()

	cancel()
	<-loopDone
	e.release(torn)
	e.sup.log("error", e.name, "listener stopped: "+err.Error())
}

// release drops the connections and clears the gauges of the generation that
// has just ended — unless a newer one has already begun.
//
// The guard matters because the teardown above it is not instant: cancelling
// the attestation loop waits for a check that may be inside a network call, and
// an automatic restart can bind a new listener in that window (SUP-537). The
// pools and the gauges belong to the endpoint, not to a generation, so closing
// them for a generation that is already over would drop the *new* listener's
// upstream connections and report it as not listening while it serves.
func (e *endpoint) release(generation int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.generation != generation {
		return
	}
	// Under the lock, so that a start cannot land between the check and the
	// close. Neither pool reaches back into this endpoint.
	e.admittedPool.closeAll()
	e.openPool.closeAll()
	e.sup.metrics.listening.WithLabelValues(e.name).Set(0)
	e.sup.metrics.admitted.WithLabelValues(e.name).Set(0)
}

// desired reports whether this endpoint is supposed to be serving.
func (e *endpoint) desired() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.wanted
}

// setDesired records an operator's intent, which is the one thing
// [Supervisor.reconcile] will not override.
func (e *endpoint) setDesired(wanted bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.wanted = wanted
}

// stop drains the listener and closes every upstream connection.
func (e *endpoint) stop(ctx context.Context) error {
	e.mu.Lock()
	if !e.running {
		e.mu.Unlock()
		return nil
	}
	server, cancel, loopDone, serveDone := e.server, e.cancel, e.loopDone, e.serveDone
	e.running = false
	e.generation++
	torn := e.generation
	e.server, e.listener, e.cancel, e.loopDone, e.serveDone = nil, nil, nil, nil, nil
	// A stopped endpoint has no verdict: it is not being re-attested, so the
	// one it had would go stale unnoticed and the next start would admit
	// traffic on it before the first check completed.
	e.verdict = nil
	e.firstVerdict = make(chan struct{})
	e.lastAttestAt, e.nextAttestAt = time.Time{}, time.Time{}
	e.mu.Unlock()

	// Shutdown first, cancel second. The listener's BaseContext is loopCtx, so
	// cancelling before the drain would abort every request in flight — the
	// opposite of what a graceful stop is for.
	err := server.Shutdown(ctx)
	if err != nil {
		// The drain budget ran out with requests still in flight; closing is
		// what the caller asked for by bounding it.
		_ = server.Close()
	}
	cancel()
	<-loopDone
	// The address is this endpoint's to hand over: a reload that retires an
	// endpoint starts its replacement on the same `listen` as soon as this
	// returns, and a bind that races the old socket's close fails for good
	// (SUP-704). Shutdown has made Serve return — or will have stopped it from
	// ever accepting — so this is bounded by one goroutine's wake-up.
	<-serveDone

	e.release(torn)
	e.sup.log("info", e.name, "listener stopped")
	return err
}

// attestLoop re-runs the full pipeline until the endpoint stops (ADR-003 §7).
// Requests are never blocked on it: they are admitted against the last verdict
// it produced — except one that would be refused, which re-checks on its own
// way through ([endpoint.retryDenied]).
//
// The period is `reattestInterval` while the endpoint is admitted, and the deny
// backoff while it is not. Traffic alone is not enough to recover from a failed
// re-attestation: the egress sidecar runs this loop with a 10-minute interval,
// and an endpoint that nobody happens to call in the next ten minutes would
// stay closed for all of them even though the upstream came back in seconds
// (SUP-422).
func (e *endpoint) attestLoop(ctx context.Context, done chan struct{}) {
	defer close(done)

	// The schedule is the loop's own state, read and written by nothing else.
	backoff := e.sup.denyBackoff()
	next := func(current *verdict) time.Duration {
		if current == nil || current.Admitted {
			backoff = e.sup.denyBackoff()
			return e.tuning.ReattestInterval
		}
		// Whichever comes sooner. The backoff exists to check more often than
		// `reattestInterval` while a denial stands; an interval already shorter
		// than the backoff stays in charge, because it is the operator saying
		// how stale a verdict may get.
		delay := min(backoff, e.tuning.ReattestInterval)
		backoff = min(backoff*2, e.sup.denyBackoffMax())
		return delay
	}

	delay := next(e.attest(ctx, forceAttest))
	e.armNext(delay)
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			delay = next(e.attest(ctx, forceAttest))
			e.armNext(delay)
			timer.Reset(delay)
		}
	}
}

// armNext records when the background loop will next run, which is what the
// dashboard's "next" column and the admin API report. It is written by the loop
// rather than by [endpoint.attest], because a check the data plane triggered on
// its own does not move the loop's schedule — and claiming it did was how a
// denied endpoint could show a next-check five minutes out while it was in fact
// being re-checked every couple of seconds.
//
// It therefore lands just after the verdict it follows rather than with it,
// which leaves the field empty for the few instructions between an endpoint's
// very first verdict and its first schedule. [status.Endpoint] renders an
// unknown next check as blank, which is what it is at that point.
func (e *endpoint) armNext(delay time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.running {
		e.nextAttestAt = e.sup.now().Add(delay)
	}
}

// attest runs one verification and installs the verdict it produced.
//
// reuse is how young the verdict in force has to be for the check to be skipped
// and that verdict returned instead; [forceAttest] skips nothing. The
// background loop and an explicit "re-attest now" force; the checks the data
// plane triggers on its own pass a window, so a burst of them cannot turn into
// a burst of handshakes against the upstream — `verdictCacheTtl` for a
// connection whose certificate did not match, [onDemandRetry] for a request
// that met a denial.
//
// It loops because a reload can land while the check is in flight: the answer
// that came back describes a trust store and a policy set that are no longer in
// force, so it is dropped and the question asked again against the ones that
// are (SUP-442). Each pass is driven by a reload that actually happened, so the
// loop terminates as soon as the configuration stops moving.
func (e *endpoint) attest(ctx context.Context, reuse time.Duration) *verdict {
	for {
		e.mu.Lock()
		// A verdict the reload left behind is not young, however recently it
		// was formed: reuse is about sparing the upstream a handshake, and the
		// question this one answered is not the question being asked.
		if reuse > 0 && e.verdict != nil && e.verdict.epoch == e.verifierEpoch &&
			e.sup.now().Sub(e.verdict.At) < reuse {
			current := e.verdict
			e.mu.Unlock()
			return current
		}
		if e.attesting {
			// Someone else is already asking the same question of the same host
			// — unless a reload has moved on since that check began, in which
			// case its answer will be discarded and joining it would hand back
			// a verdict the reload invalidated. Wait for it either way, so two
			// checks never run against one upstream at once, and then ask
			// again.
			waiting, superseded := e.attestDone, e.attestEpoch != e.verifierEpoch
			e.mu.Unlock()
			select {
			case <-waiting:
			case <-ctx.Done():
				return e.current()
			}
			if superseded && ctx.Err() == nil {
				continue
			}
			return e.current()
		}
		e.attesting = true
		e.attestDone = make(chan struct{})
		e.attestEpoch = e.verifierEpoch
		done, generation, epoch := e.attestDone, e.generation, e.verifierEpoch
		e.mu.Unlock()

		result := e.verify(ctx)
		result.epoch = epoch

		e.mu.Lock()
		if e.generation != generation {
			// The listener was stopped while this verification was in flight. Its
			// answer describes an endpoint that no longer exists.
			e.attesting = false
			e.mu.Unlock()
			close(done)
			return result
		}
		if e.verifierEpoch != epoch {
			// A reload replaced the trust store and the policy set under this
			// check. Installing its verdict now would enforce the superseded
			// configuration — a withdrawn root still trusted, or a freshly
			// granted one still refused — for as long as the verdict stood,
			// and leave the endpoint reporting a reason naming a trust list
			// that no longer exists (SUP-442).
			e.attesting = false
			e.mu.Unlock()
			close(done)
			if ctx.Err() != nil {
				// Nobody is waiting for a better answer any more.
				return result
			}
			continue
		}
		previous := e.verdict
		// The data plane moves first, under the same hold of e.mu that publishes
		// the verdict. Otherwise there is a window in which a reader of e.current()
		// — a single-flight waiter returning from here, a first-request waiter
		// released by firstVerdict, or any concurrent request — sees an admitted
		// verdict while the admitted pool is still pinned to whatever the previous
		// denial left it at. Such a request would be forwarded over a connection
		// the pool was never holding to the attested leaf, and recorded as `allow`;
		// and the re-pin that followed would sweep that connection out from under
		// it mid-response (SUP-428). Publishing after the pin leaves no such
		// window: by the time a verdict is visible, the pool already matches it.
		e.movePool(result)
		e.verdict = result
		e.lastAttestAt = result.At
		e.attesting = false
		first := e.firstVerdict
		select {
		case <-first: // already closed
		default:
			close(first)
		}
		e.mu.Unlock()
		close(done)

		e.reportVerdict(previous, result)
		return result
	}
}

// supersede retires every verdict formed against the configuration this
// endpoint was verified under until now, including one whose check is still in
// flight: [endpoint.attest] drops such an answer on its way back in and asks
// the question again (SUP-442).
//
// It does not clear the verdict in force. A reload that added a trusted root
// must not drop the traffic a verdict already admits — the endpoint keeps
// serving on it until the re-verification [Supervisor.Reload] forces lands,
// which is the whole reason the listener survives a reload at all.
func (e *endpoint) supersede() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.verifierEpoch++
}

// verify runs the verification seam and turns whatever came back into a
// verdict. A verifier that errors outright is a denial, not a crash: the
// endpoint stays up and says why it is refusing traffic.
func (e *endpoint) verify(ctx context.Context) *verdict {
	ctx, cancel := context.WithTimeout(ctx, e.tuning.InitialTimeout)
	defer cancel()

	report, err := e.sup.verify(ctx, status.VerifyRequest{
		Endpoint: e.name, Hostname: e.hostname, Port: e.port,
	})
	now := e.sup.now()
	if err != nil || report == nil {
		reason := "the verifier failed"
		if err != nil {
			reason = err.Error()
		}
		return &verdict{At: now, Stage: "fetch", Reason: reason,
			Report: &status.Report{Endpoint: e.name, Hostname: e.hostname, Port: e.port,
				CheckedAt: now, Stage: "fetch", Reason: reason}}
	}
	stage, reason := report.Stage, report.Reason
	if !report.Admitted && reason == "" {
		reason = report.Denied()
	}
	return &verdict{
		Report: report, At: now, Admitted: report.Admitted,
		Stage: stage, Reason: reason, Unreachable: report.Unreachable,
		Leaf: report.ObservedTLSFingerprint,
	}
}

// retryDenied re-attests on the way through a request that met a denial, and
// returns the verdict the request is then admitted against.
//
// Without it the endpoint stays closed until the next `reattestInterval` tick,
// so a few seconds of a flaky network become minutes of refused traffic even
// though every arriving request is evidence that someone wants the check redone
// (SUP-422). The retry is bounded twice over: by [onDemandRetry], which is both
// how long the request waits — a check that has not finished by then installs
// its verdict for the requests behind this one — and how often a new check may
// start, and by the single-flight guard in [endpoint.attest], which collapses a
// burst of refused requests into one verification.
//
// Under `failMode: open` the request is not held up at all: traffic is already
// flowing, so the re-check runs in the background and upgrades the endpoint for
// the requests after this one.
func (e *endpoint) retryDenied(ctx context.Context, current *verdict) *verdict {
	if e.sup.now().Sub(current.At) < onDemandRetry {
		return current
	}
	// Not the request's own context: it is about to be answered either way, and
	// a check that outlives it still installs a verdict the next request uses.
	detached := context.WithoutCancel(ctx)
	if e.tuning.FailMode == config.FailOpen {
		go e.attest(detached, onDemandRetry)
		return current
	}

	fresh := make(chan *verdict, 1)
	go func() { fresh <- e.attest(detached, onDemandRetry) }()
	timer := time.NewTimer(onDemandRetry)
	defer timer.Stop()
	select {
	case result := <-fresh:
		if result != nil {
			return result
		}
	case <-timer.C: // still running; answer on what is in force and let it land
	case <-ctx.Done(): // the client hung up
	}
	return current
}

// movePool moves the data plane onto a new verdict: it re-pins the admitted
// connection pool and closes what the new verdict no longer covers.
//
// Called with e.mu held, so that the move and the verdict it belongs to become
// visible together — see the comment at the call site in [endpoint.attest] for
// why the order matters. Taking pool.mu under endpoint.mu is the lock order
// [endpoint.release] already establishes, and nothing the pool does reaches back
// into the endpoint: [pool.forget], which a Close calls into, takes pool.mu
// alone, and setPin closes outside its own hold for exactly that reason.
//
// It has to stay quick, because every reader of the verdict is waiting on the
// same lock. The sweep is what could have been slow, and [discardAll] is why it
// is not: a revoked connection's socket is dropped rather than shut down
// politely. The sweep cannot be deferred past the publish instead — the
// transport's idle pool is not pin-aware, so a connection left in it is one a
// newly admitted request could ride under the pin it was just revoked from.
func (e *endpoint) movePool(current *verdict) {
	if current.Admitted {
		// Pinning to the observed leaf is what makes the verdict a statement
		// about a channel rather than about a hostname. setPin closes every
		// connection opened under the previous leaf.
		e.admittedPool.setPin(current.Leaf)
		return
	}
	e.admittedPool.setPin("")
	if e.tuning.FailMode == config.FailClosed {
		// ADR-003 §7: a flip to deny under fail-closed takes down the
		// connections already carrying traffic, not just the next request.
		e.admittedPool.closeAll()
	}
}

// reportVerdict records a new verdict everywhere an operator reads one:
// metrics, the log, the audit log and the status snapshot. It runs after
// [endpoint.movePool] has moved the data plane and the verdict is published,
// because none of it is on the admission path and all of it takes other locks.
func (e *endpoint) reportVerdict(previous, current *verdict) {
	result := "admitted"
	if !current.Admitted {
		result = current.Stage
		if result == "" {
			result = "policy"
		}
	}
	e.sup.metrics.attestations.WithLabelValues(e.name, result).Inc()
	e.sup.metrics.admitted.WithLabelValues(e.name).Set(boolGauge(current.Admitted))

	if previous != nil && previous.Admitted == current.Admitted &&
		previous.Stage == current.Stage && previous.Reason == current.Reason {
		return // a re-attestation that confirmed what was already true
	}

	e.sup.metrics.transitions.WithLabelValues(e.name, verdictLabel(previous), verdictLabel(current)).Inc()
	stage, reason := current.denial()
	if current.Admitted {
		e.sup.log("info", e.name, "verdict allow: admitted")
	} else {
		level := "error"
		if e.tuning.FailMode == config.FailOpen {
			level = "warn"
		}
		e.sup.log(level, e.name, "verdict deny — "+stage+": "+reason)
	}
	e.sup.audit.record(AuditEntry{
		At: current.At, Event: AuditVerdict, Endpoint: e.name,
		Admitted: current.Admitted, Stage: nonAdmitted(current, stage), Reason: nonAdmitted(current, reason),
		EvidenceDigest:         attestation.FormatDigestHex(current.Report.EvidenceDigest),
		ObservedTLSFingerprint: attestation.FormatDigestHex(current.Leaf),
		Root:                   current.Report.Root,
		RootAnchor:             current.Report.RootAnchor(),
		FailMode:               e.tuning.FailMode,
	})
	e.sup.publishSnapshot()
}

func nonAdmitted(v *verdict, value string) string {
	if v.Admitted {
		return ""
	}
	return value
}

func verdictLabel(v *verdict) string {
	switch {
	case v == nil:
		return "unknown"
	case v.Admitted:
		return "allow"
	default:
		return "deny"
	}
}

func boolGauge(b bool) float64 {
	if b {
		return 1
	}
	return 0
}

// current returns the verdict in force, or nil before the first one lands.
func (e *endpoint) current() *verdict {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.verdict
}

// await returns the verdict in force, waiting up to initialTimeout for the
// first one. Only the very first requests of an endpoint's life ever wait:
// after that there is always a verdict, and re-attestation replaces it in the
// background (ADR-003 §7).
func (e *endpoint) await(ctx context.Context) *verdict {
	e.mu.Lock()
	current, first, timeout := e.verdict, e.firstVerdict, e.tuning.InitialTimeout
	e.mu.Unlock()
	if current != nil {
		return current
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-first:
	case <-timer.C:
	case <-ctx.Done():
	}
	return e.current()
}

// snapshot renders the endpoint's live state for the dashboard and the admin
// API.
func (e *endpoint) snapshot() status.Endpoint {
	e.mu.Lock()
	running, bindErr, serveErr := e.running, e.bindErr, e.serveErr
	current := e.verdict
	out := status.Endpoint{
		Name: e.name, Listen: e.listen, Upstream: e.upstream, FailMode: e.tuning.FailMode,
		LastAttestAt: e.lastAttestAt, NextAttestAt: e.nextAttestAt,
	}
	e.mu.Unlock()

	out.RequestsPerSecond, out.BytesIn, out.BytesOut = e.stats.read()
	if current != nil {
		out.Report = current.Report
		out.PublishedDigest = current.Report.EvidenceDigest
	}

	if !running {
		// Nothing is crossing a listener that is not there, whatever the reason
		// below turns out to be.
		out.RequestsPerSecond, out.BytesIn, out.BytesOut = 0, 0, 0
	}

	switch {
	case bindErr != "":
		out.Health, out.Reason = status.Broken, "cannot bind "+e.listen+": "+bindErr
	case serveErr != "":
		// Broken rather than stopped: `stopped` is what an operator asked for,
		// and a listener that went away on its own is the opposite of that.
		out.Health, out.Reason = status.Broken, "listener stopped: "+serveErr
	case !running:
		out.Health, out.Reason = status.Stopped, "listener stopped"
	case current == nil:
		out.Health, out.Reason = status.Attesting, "waiting for the first verdict"
	case current.Admitted:
		out.Health = status.Confidential
	default:
		stage, reason := current.denial()
		out.Reason = stage + ": " + reason
		out.Health = status.Broken
		if e.tuning.FailMode == config.FailOpen {
			out.Health = status.NonConfidential
		}
	}
	return out
}
