package config

import (
	"fmt"
	"net"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/Super-Protocol/confidential-router/apps/gatekeeper/pkg/attestation/attestedroot"
)

// Patterns kept in lockstep with schemas/gatekeeper-config.schema.json. They are
// duplicated rather than derived so that loading never depends on shipping the
// JSON schema next to the binary; libs/types' schema test guards the other side.
var (
	namePattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	listenPattern   = regexp.MustCompile(`^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):([0-9]{1,5})$`)
	upstreamPattern = regexp.MustCompile(`^https://[^/?#]+/?$`)
	// A registry mirror may be a plain http:// one — it is commonly a local
	// file server in an air-gapped deployment, and the signatures it serves are
	// checked against a key pinned in the binary, so the transport carries no
	// trust to protect.
	registryURLPattern = regexp.MustCompile(`^https?://[^?#]+$`)
	pemPattern         = regexp.MustCompile(`(?s)^-----BEGIN CERTIFICATE-----.+-----END CERTIFICATE-----\s*$`)
	logLevels          = []string{"debug", "info", "warn", "error"}
	logFormats         = []string{"text", "json"}
	failModes          = []string{FailClosed, FailOpen}
)

// FieldError is one validation problem, addressed by its path in the document.
type FieldError struct {
	// Path is a dotted/indexed path such as `endpoints[1].listen`.
	Path string
	// Message says what is wrong and, where useful, what was expected.
	Message string
	// Incomplete marks a problem that is only about the configuration not being
	// *runnable yet* — a required list that is still empty — rather than about a
	// value being wrong. A config is built up one command at a time
	// (`gatekeeper init`, then `trust roots add`, then `endpoint add`), so the
	// editing commands accept an incomplete file; [Config.Validate], which
	// `gatekeeper config validate` and startup use, does not.
	Incomplete bool
}

func (e FieldError) Error() string { return e.Path + ": " + e.Message }

// ValidationError aggregates every problem found in one pass, so a user fixing
// a config sees all of them at once instead of one per run.
type ValidationError struct {
	// Source is the file the problems came from, when known.
	Source string
	Errors []FieldError
}

func (e *ValidationError) Error() string {
	var b strings.Builder
	where := "configuration"
	if e.Source != "" {
		where = e.Source
	}
	fmt.Fprintf(&b, "invalid %s (%d problem", where, len(e.Errors))
	if len(e.Errors) != 1 {
		b.WriteByte('s')
	}
	b.WriteString("):")
	for _, fe := range e.Errors {
		b.WriteString("\n  - " + fe.Error())
	}
	return b.String()
}

type problems struct {
	list []FieldError
}

func (p *problems) addf(path, format string, args ...any) {
	p.list = append(p.list, FieldError{Path: path, Message: fmt.Sprintf(format, args...)})
}

// addIncompletef records a problem that only means "not runnable yet"; see
// [FieldError.Incomplete].
func (p *problems) addIncompletef(path, format string, args ...any) {
	p.list = append(p.list, FieldError{Path: path, Message: fmt.Sprintf(format, args...), Incomplete: true})
}

// Validate reproduces the JSON schema's constraints plus the cross-field rules
// the schema cannot express (unique names, unique listen addresses). It returns
// a *ValidationError listing every problem, or nil.
func (c *Config) Validate() error { return c.validate(true) }

// ValidateEditable checks everything [Config.Validate] does except whether the
// file is complete enough to run: an empty `trustedRoots`, an endpoint list
// with no entries and an endpoint without pins are all accepted.
//
// It is what the config-editing commands validate against. `gatekeeper init`
// deliberately writes a config that is not yet runnable, and every `trust`/
// `endpoint` command that fills it in has to be able to save its result —
// while still refusing to write a malformed value. Readiness is reported by
// `gatekeeper config validate` and enforced at startup.
func (c *Config) ValidateEditable() error { return c.validate(false) }

func (c *Config) validate(completeness bool) error {
	p := &problems{}

	if c.Version != SchemaVersion {
		p.addf("version", "must be %d, got %d", SchemaVersion, c.Version)
	}

	c.validateRoots(p)
	c.validateAttestedRoots(p)
	c.validatePolicies(p)
	validateTuning(p, yamlField("defaults"), c.Defaults)
	c.validateEndpoints(p)
	c.validateObservability(p)
	c.validateOverlays(p)

	list := p.list
	if !completeness {
		list = list[:0:0]
		for _, fe := range p.list {
			if !fe.Incomplete {
				list = append(list, fe)
			}
		}
	}
	if len(list) == 0 {
		return nil
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Path < list[j].Path })
	return &ValidationError{Source: c.Path, Errors: list}
}

func (c *Config) validateRoots(p *problems) {
	// An empty manual list is only a gap when nothing else can supply a trust
	// anchor. With attested roots on, a Swarm cloud's own certificate authority
	// is checked against hardware and the signed-measurement registry, so a
	// config with no `trustedRoots` is a complete one — that is the whole point
	// of the anchor.
	if len(c.TrustedRoots) == 0 && !c.AttestedRootsEnabled() {
		p.addIncompletef("trustedRoots",
			"at least one trusted root is required while attestedRoots.enabled is false — "+
				"the gatekeeper has no other trust anchor")
	}
	seen := map[string]int{}
	for i, root := range c.TrustedRoots {
		path := fmt.Sprintf("trustedRoots[%d]", i)
		validateName(p, path+".name", root.Name)
		if prev, dup := seen[root.Name]; dup && root.Name != "" {
			p.addf(path+".name", "duplicate name %q (already used by trustedRoots[%d])", root.Name, prev)
		} else if root.Name != "" {
			seen[root.Name] = i
		}
		switch {
		case root.PEM != "" && root.PEMFile != "":
			p.addf(path, "set either pem or pemFile, not both")
		case root.PEM == "" && root.PEMFile == "":
			p.addf(path, "one of pem or pemFile is required")
		case root.PEM != "" && !pemPattern.MatchString(strings.TrimSpace(root.PEM)+"\n"):
			p.addf(path+".pem", "is not a PEM certificate block (expected -----BEGIN CERTIFICATE-----…-----END CERTIFICATE-----)")
		}
	}
}

func (c *Config) validateAttestedRoots(p *problems) {
	if c.AttestedRoots == nil {
		return
	}
	switch c.AttestedRoots.RequireNetworkType {
	case "", NetworkTypeAny, NetworkTypeTrusted:
	default:
		p.addf("attestedRoots.requireNetworkType", "must be %q or %q, got %q",
			NetworkTypeAny, NetworkTypeTrusted, c.AttestedRoots.RequireNetworkType)
	}
	if url := c.AttestedRoots.RegistryBaseURL; url != "" && !registryURLPattern.MatchString(url) {
		p.addf("attestedRoots.registryBaseUrl",
			"must be an http:// or https:// base URL without query or fragment, got %q", url)
	}
	if ttl := c.AttestedRoots.CacheTTL; ttl != nil && ttl.Std() <= 0 {
		p.addf("attestedRoots.cacheTtl", "must be positive, got %s", ttl)
	}
	seen := map[string]int{}
	for i, raw := range c.AttestedRoots.TrustedMeasurements {
		path := fmt.Sprintf("attestedRoots.trustedMeasurements[%d]", i)
		normalized, err := attestedroot.ParseMeasurement(raw)
		if err != nil {
			p.addf(path, "%s", err)
			continue
		}
		// A duplicate is harmless to the verifier and a sign the operator lost
		// track of what they pinned, which is the thing this list exists to
		// keep legible.
		if prev, dup := seen[normalized]; dup {
			p.addf(path, "duplicate measurement (already pinned by attestedRoots.trustedMeasurements[%d])", prev)
			continue
		}
		seen[normalized] = i
	}
}

func (c *Config) validatePolicies(p *problems) {
	seen := map[string]int{}
	for i, pol := range c.Policies {
		path := fmt.Sprintf("policies[%d]", i)
		validateName(p, path+".name", pol.Name)
		if prev, dup := seen[pol.Name]; dup && pol.Name != "" {
			p.addf(path+".name", "duplicate name %q (already used by policies[%d])", pol.Name, prev)
		} else if pol.Name != "" {
			seen[pol.Name] = i
		}
		switch {
		case pol.File == "":
			p.addf(path+".file", "is required")
		case !strings.HasSuffix(pol.File, ".rego"):
			p.addf(path+".file", "must point at a .rego module, got %q", pol.File)
		}
	}
}

func (c *Config) validateEndpoints(p *problems) {
	if len(c.Endpoints) == 0 {
		p.addIncompletef("endpoints", "at least one endpoint is required")
	}
	names := map[string]int{}
	listens := map[string]int{}
	// The measurement list is global, so the one problem it can have is
	// reported after the loop rather than once per endpoint that needs it.
	var needsMeasurements string
	for i, ep := range c.Endpoints {
		path := fmt.Sprintf("endpoints[%d]", i)
		validateName(p, path+".name", ep.Name)
		if prev, dup := names[ep.Name]; dup && ep.Name != "" {
			p.addf(path+".name", "duplicate name %q (already used by endpoints[%d])", ep.Name, prev)
		} else if ep.Name != "" {
			names[ep.Name] = i
		}

		validateListen(p, path+".listen", ep.Listen)
		if prev, dup := listens[ep.Listen]; dup && ep.Listen != "" {
			p.addf(path+".listen", "duplicate listen address %q (already used by endpoints[%d])", ep.Listen, prev)
		} else if ep.Listen != "" {
			listens[ep.Listen] = i
		}

		switch {
		case ep.Upstream == "":
			p.addf(path+".upstream", "is required")
		case !upstreamPattern.MatchString(ep.Upstream):
			p.addf(path+".upstream", "must be an https:// base URL without path, query or fragment, got %q", ep.Upstream)
		}

		if c.validateEndpointTrust(p, path, ep) && needsMeasurements == "" {
			needsMeasurements = ep.Name
		}
		pinned := map[string]int{}
		for j, digest := range ep.TrustedEvidence {
			dpath := fmt.Sprintf("%s.trustedEvidence[%d]", path, j)
			// The shape check is the shared parser's, not a regex of our own:
			// a pin this file accepts has to be one pkg/attestation — and the
			// TypeScript tooling — also reads as a digest.
			if !IsEvidenceDigest(digest) {
				p.addf(dpath,
					"is not an evidenceDigest (expected sha256:<64 hex> — the form the CLI prints — "+
						"or sha256/<43 canonical base64url chars>, sha256/<64 hex>, bare 64 hex), got %q", digest)
				continue
			}
			if prev, dup := pinned[digest]; dup {
				p.addf(dpath, "duplicate pin (already listed at index %d)", prev)
				continue
			}
			pinned[digest] = j
		}

		validateTuning(p, yamlField(path), ep.Tuning)
	}

	if needsMeasurements != "" && (c.AttestedRoots == nil || len(c.AttestedRoots.TrustedMeasurements) == 0) {
		p.addIncompletef("attestedRoots.trustedMeasurements",
			"at least one measurement is required by endpoint %q (trust: %s) — there is no trust-on-first-use",
			needsMeasurements, TrustCloudMeasurement)
	}
}

// validateEndpointTrust enforces the one-mode rule: an endpoint declares what
// it trusts by pinning evidence digests, by `trust: cloud-measurement`, or by
// both factors at once under `trust: measurement-and-digest` — never by a pin
// beside a mode that would not enforce it, and never by nothing.
//
// A pin under `cloud-measurement` is a hard error rather than a precedence
// rule. The two modes ask different questions, and a file that answers both
// leaves a reader unable to say which one is enforced — a pin that looks
// authoritative while a cloud-wide rule actually admits the traffic is exactly
// the misreading this refuses. `measurement-and-digest` is the mode that asks
// both questions, and says so.
//
// It reports whether this endpoint needs `attestedRoots.trustedMeasurements` to
// be non-empty, which the caller checks once for the whole file.
func (c *Config) validateEndpointTrust(p *problems, path string, ep Endpoint) bool {
	if ep.Trust != "" && !slices.Contains(trustModes, ep.Trust) {
		p.addf(path+".trust", "must be one of %s, got %q", strings.Join(trustModes, ", "), ep.Trust)
		return false
	}

	mode := ep.TrustMode()
	if mode == TrustEvidenceDigest {
		if len(ep.TrustedEvidence) == 0 {
			p.addIncompletef(path+".trustedEvidence",
				"at least one pinned evidenceDigest is required — there is no trust-on-first-use")
		}
		return false
	}

	if mode == TrustCloudMeasurement && len(ep.TrustedEvidence) > 0 {
		p.addf(path+".trustedEvidence",
			"must be empty when trust is %s: that mode admits any deployment on a trusted cloud, "+
				"so a pin listed here would not be enforced — use trust: %s to require both",
			TrustCloudMeasurement, TrustMeasurementAndDigest)
	}
	// Both cloud modes *are* the attested-root check plus a measurement list,
	// so a file that disables the anchor can never admit this endpoint.
	// Reported here, where the contradiction is, rather than as a silent deny
	// at request time.
	if !c.AttestedRootsEnabled() {
		p.addf(path+".trust",
			"%s requires the attested-root anchor, but attestedRoots.enabled is false — "+
				"this endpoint could never admit traffic", mode)
	}
	// Two-factor trust is approved from what a verification has seen, so it
	// runs before either factor is configured: the verdict names what is
	// missing (TrustMeasurementAndDigest). Only the measurement-only mode
	// makes an empty list a configuration that cannot start.
	return mode == TrustCloudMeasurement
}

func (c *Config) validateObservability(p *problems) {
	if c.Log.Level != "" && !slices.Contains(logLevels, c.Log.Level) {
		p.addf("log.level", "must be one of %s, got %q", strings.Join(logLevels, ", "), c.Log.Level)
	}
	if c.Log.Format != "" && !slices.Contains(logFormats, c.Log.Format) {
		p.addf("log.format", "must be one of %s, got %q", strings.Join(logFormats, ", "), c.Log.Format)
	}
	if c.Metrics != nil {
		validateListen(p, "metrics.listen", c.Metrics.Listen)
	}
	if c.Admin != nil {
		validateAdminListen(p, "admin.listen", c.Admin.Listen)
	}
	if c.Audit != nil && strings.TrimSpace(c.Audit.File) == "" {
		p.addf("audit.file", "is required")
	}
}

// validateAdminListen accepts a unix socket path or a loopback host:port, and
// nothing else.
//
// The admin API answers with verdicts, evidence digests and traffic counters
// for every endpoint. Binding it to a routable address would publish the user's
// trust decisions to the network, so the refusal is here rather than in a
// warning: there is no configuration in which a remote admin listener is what
// someone meant.
func validateAdminListen(p *problems, path, addr string) {
	if socket, ok := strings.CutPrefix(addr, unixPrefix); ok {
		if strings.TrimSpace(socket) == "" {
			p.addf(path, "unix socket path is empty")
		}
		return
	}
	m := listenPattern.FindStringSubmatch(addr)
	if m == nil {
		p.addf(path, "must be unix:<path> or a loopback host:port, e.g. 127.0.0.1:9465, got %q", addr)
		return
	}
	port, err := strconv.Atoi(m[2])
	if err != nil || port < 1 || port > 65535 {
		p.addf(path, "port must be between 1 and 65535, got %q", m[2])
	}
	if !isLoopbackHost(m[1]) {
		p.addf(path, "must bind a loopback address — the admin API exposes verdicts and is local-only, got %q", m[1])
	}
}

// isLoopbackHost reports whether a host from a listen address can only be
// reached from this machine.
func isLoopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	if ip := net.ParseIP(strings.Trim(host, "[]")); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// namer maps a tuning field to how the layer being validated spells it, so a
// bad value is reported as `endpoints[0].failMode`, `$CR_GATEKEEPER_FAIL_MODE`
// or `-fail-mode` depending on where it came from.
type namer func(field string) string

func yamlField(prefix string) namer {
	return func(field string) string { return prefix + "." + field }
}

func validateTuning(p *problems, name namer, t EndpointTuning) {
	if t.FailMode != "" && !slices.Contains(failModes, t.FailMode) {
		p.addf(name("failMode"), "must be one of %s, got %q", strings.Join(failModes, ", "), t.FailMode)
	}
	for _, d := range []struct {
		field string
		value *Duration
	}{
		{"reattestInterval", t.ReattestInterval},
		{"verdictCacheTtl", t.VerdictCacheTTL},
		{"maxBundleAge", t.MaxBundleAge},
		{"initialTimeout", t.InitialTimeout},
		{"responseHeaderTimeout", t.ResponseHeaderTimeout},
	} {
		if d.value != nil && *d.value <= 0 {
			p.addf(name(d.field), "must be greater than zero")
		}
	}
}

// validateOverlays checks the environment and command-line layers. They are not
// part of the decoded document, so without this a typo such as
// CR_GATEKEEPER_FAIL_MODE=opne would silently become the effective fail mode of
// every endpoint.
func (c *Config) validateOverlays(p *problems) {
	validateTuning(p, envVarName(""), c.envOverlay.global)

	endpoints := make([]string, 0, len(c.envOverlay.perEndpoint))
	for name := range c.envOverlay.perEndpoint {
		endpoints = append(endpoints, name)
	}
	sort.Strings(endpoints)
	for _, name := range endpoints {
		validateTuning(p, envVarName(name), c.envOverlay.perEndpoint[name])
	}

	validateTuning(p, flagName, c.flagOverlay.global)
}

func validateName(p *problems, path, name string) {
	switch {
	case name == "":
		p.addf(path, "is required")
	case !namePattern.MatchString(name):
		p.addf(path, "must be lower-case letters, digits or dashes starting with a letter or digit (max 63 chars), got %q", name)
	}
}

func validateListen(p *problems, path, addr string) {
	if addr == "" {
		p.addf(path, "is required")
		return
	}
	m := listenPattern.FindStringSubmatch(addr)
	if m == nil {
		p.addf(path, "must be host:port, e.g. 127.0.0.1:8787, got %q", addr)
		return
	}
	port, err := strconv.Atoi(m[2])
	if err != nil || port < 1 || port > 65535 {
		p.addf(path, "port must be between 1 and 65535, got %q", m[2])
	}
}
