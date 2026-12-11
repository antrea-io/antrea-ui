// Copyright 2026 Antrea Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package supportbundle

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"testing/synctest"

	"github.com/go-logr/logr/testr"
	"github.com/madflojo/testcerts"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	apisv1 "antrea.io/antrea-ui/apis/v1"
	serverconfig "antrea.io/antrea-ui/pkg/config/server"
)

// These tests exercise connect and single protocol calls rather than a whole collection: what
// matters here is what reaches the source.

type receivedRequest struct {
	method     string
	header     http.Header
	serverName string
}

func newTLSSourceServer(t *testing.T) (*httptest.Server, func() []receivedRequest) {
	var mutex sync.Mutex
	var received []receivedRequest
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mutex.Lock()
		received = append(received, receivedRequest{method: r.Method, header: r.Header.Clone(), serverName: r.TLS.ServerName})
		mutex.Unlock()
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusAccepted)
		}
		_ = json.NewEncoder(w).Encode(sourceBundle("remote-1", apisv1.SupportBundleStatusCollected, ""))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []receivedRequest {
		mutex.Lock()
		defer mutex.Unlock()
		return append([]receivedRequest(nil), received...)
	}
}

func httpsConfig(srv *httptest.Server) *serverconfig.SupportBundleHTTPSSource {
	caData := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	return &serverconfig.SupportBundleHTTPSSource{URL: srv.URL + "/api/v1", CAData: string(caData)}
}

// fakeTokenSource hands out a token naming the audience it was built for.
type fakeTokenSource struct{ audience string }

func (f *fakeTokenSource) Token(context.Context) (string, error) {
	return "token-for-" + f.audience, nil
}

func newFakeTokenSource(audience string) TokenSource { return &fakeTokenSource{audience: audience} }

var testCollection = requester{username: testRequester, bundleID: "bundle-1"}

// createOnce connects to s and sends a create request.
func createOnce(t *testing.T, s source) error {
	p := &protocolClient{conn: s.connect(testCollection), maxBytes: 1024}
	id, _, err := p.create(t.Context(), &apisv1.SupportBundleRequest{})
	if err == nil {
		assert.Equal(t, "remote-1", id)
	}
	return err
}

// An https source gets, on every request, a token minted for antrea-ui-admin with its own
// audience, and the audit headers naming the requester and the bundle.
func TestHTTPSSourceRequestsCarryAdminTokenAndAuditHeaders(t *testing.T) {
	srv, received := newTLSSourceServer(t)
	config := testConfig(t)
	config.ExtraSources = []serverconfig.SupportBundleExtraSource{{Name: "foo", HTTPS: httpsConfig(srv)}}
	mi, err := NewManager(Options{Logger: testr.New(t), Config: config, NewAdminTokenSource: newFakeTokenSource})
	require.NoError(t, err)
	m := mi.(*manager)
	require.Len(t, m.extraSources, 1)

	const username = "alice@example.com/ü x"
	p := &protocolClient{conn: m.extraSources[0].source.connect(requester{username: username, bundleID: "bundle-1"}), maxBytes: 1024}
	id, _, err := p.create(t.Context(), &apisv1.SupportBundleRequest{})
	require.NoError(t, err)
	_, _, err = p.status(t.Context(), id)
	require.NoError(t, err)
	_, err = p.download(t.Context(), id, &bytes.Buffer{})
	require.NoError(t, err)
	require.NoError(t, p.delete(id))

	requests := received()
	require.Len(t, requests, 4)
	for _, r := range requests {
		assert.Equal(t, "Bearer token-for-supportbundle.ui.antrea.io/foo", r.header.Get("Authorization"), r.method)
		assert.Equal(t, "alice@example.com%2F%C3%BC%20x", r.header.Get("X-Antrea-UI-Requested-By"), r.method)
		assert.Equal(t, "bundle-1", r.header.Get("X-Antrea-UI-Support-Bundle"), r.method)
	}
}

// An apiServer source tells the apiserver who requested the bundle through a user extra, whose
// value is percent-encoded: a header value cannot hold every character a username can.
func TestAPIServerSourcePercentEncodesRequester(t *testing.T) {
	var header http.Header
	rt := roundTripperFunc(func(req *http.Request) (*http.Response, error) {
		header = req.Header.Clone()
		return &http.Response{StatusCode: http.StatusAccepted, Body: io.NopCloser(strings.NewReader(`{"metadata":{"name":"remote-1"},"status":{"phase":"Collecting"}}`)), Request: req}, nil
	})
	s := newAPIServerSource("foo", apisv1.SupportBundleSourceKindExtra, &url.URL{Scheme: "https", Host: testAPIServerHost}, "/apis/foo.example.com/v1", rt, testAdminUser)
	p := &protocolClient{conn: s.connect(requester{username: "alice\n/ü x", bundleID: "bundle-1"}), maxBytes: 1024}
	_, _, err := p.create(t.Context(), &apisv1.SupportBundleRequest{})
	require.NoError(t, err)
	assert.Equal(t, []string{"alice%0A%2F%C3%BC%20x"}, header.Values("Impersonate-Extra-supportbundle.ui.antrea.io%2Frequested-by"))
	assert.Equal(t, []string{"bundle-1"}, header.Values("Impersonate-Extra-supportbundle.ui.antrea.io%2Fbundle-id"))
}

// A transport error on a status poll is retried, unless the collection is over.
func TestStatusTransportErrorIsTransient(t *testing.T) {
	rt := roundTripperFunc(func(req *http.Request) (*http.Response, error) {
		return nil, fmt.Errorf("connection reset")
	})
	s := newAPIServerSource("foo", apisv1.SupportBundleSourceKindExtra, &url.URL{Scheme: "https", Host: testAPIServerHost}, "/apis/foo.example.com/v1", rt, testAdminUser)
	p := &protocolClient{conn: s.connect(testCollection), maxBytes: 1024}
	_, _, err := p.status(t.Context(), "remote-1")
	var transient *transientError
	assert.ErrorAs(t, err, &transient)

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, _, err = p.status(ctx, "remote-1")
	require.Error(t, err)
	assert.NotErrorAs(t, err, &transient)
}

// A status response whose body is cut short by the connection is retried, unless the collection is
// over, but not a body that is invalid or too large. A read error after a complete value does not
// matter.
func TestStatusBodyReadErrorIsTransient(t *testing.T) {
	cutShort := func(prefix string) func() io.Reader {
		return func() io.Reader {
			return io.MultiReader(strings.NewReader(prefix), iotest.ErrReader(errors.New("connection reset")))
		}
	}
	for _, tc := range []struct {
		name          string
		body          func() io.Reader
		canceled      bool
		wantErr       bool
		wantTransient bool
	}{
		{
			name:          "read error",
			body:          cutShort(`{"metadata":`),
			wantErr:       true,
			wantTransient: true,
		},
		{
			name:     "read error after cancellation",
			body:     cutShort(`{"metadata":`),
			canceled: true,
			wantErr:  true,
		},
		{
			name: "read error after a complete value",
			body: cutShort(`{"metadata":{"name":"remote-1"}}`),
		},
		{
			name:    "invalid JSON",
			body:    func() io.Reader { return strings.NewReader(`{"metadata":`) },
			wantErr: true,
		},
		{
			name:    "too large",
			body:    func() io.Reader { return io.MultiReader(strings.NewReader(`{"metadata":{"name":"`), &countingReader{}) },
			wantErr: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt := roundTripperFunc(func(req *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(tc.body()), Request: req}, nil
			})
			s := newAPIServerSource("foo", apisv1.SupportBundleSourceKindExtra, &url.URL{Scheme: "https", Host: testAPIServerHost}, "/apis/foo.example.com/v1", rt, testAdminUser)
			p := &protocolClient{conn: s.connect(testCollection), maxBytes: 1024}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tc.canceled {
				cancel()
			}
			b, _, err := p.status(ctx, "remote-1")
			if !tc.wantErr {
				require.NoError(t, err)
				assert.Equal(t, "remote-1", b.Metadata.Name)
				return
			}
			require.Error(t, err)
			var transient *transientError
			assert.Equal(t, tc.wantTransient, errors.As(err, &transient), err.Error())
		})
	}
}

func TestNewManagerRequiresTokenSourceForHTTPSSource(t *testing.T) {
	config := testConfig(t)
	config.ExtraSources = []serverconfig.SupportBundleExtraSource{{Name: "foo", HTTPS: &serverconfig.SupportBundleHTTPSSource{URL: "https://foo.example.com"}}}
	_, err := NewManager(Options{Logger: testr.New(t), Config: config})
	assert.ErrorContains(t, err, "no admin token source")

	// Sources reached through the apiserver do not need one.
	config.ExtraSources = []serverconfig.SupportBundleExtraSource{apiServerExtraSource("bar", "bar.example.com")}
	_, err = NewManager(Options{Logger: testr.New(t), Config: config, APIServerURL: &url.URL{Scheme: "https", Host: testAPIServerHost}})
	assert.NoError(t, err)
}

func TestHTTPSSourceVerifiesServerCertificate(t *testing.T) {
	srv, received := newTLSSourceServer(t)
	config := httpsConfig(srv)
	config.CAData = ""
	s, err := newHTTPSSource(testr.New(t), "foo", config, newFakeTokenSource("foo"))
	require.NoError(t, err)
	assert.ErrorContains(t, createOnce(t, s), "certificate")
	assert.Empty(t, received())

	config.InsecureSkipVerify = true
	s, err = newHTTPSSource(testr.New(t), "foo", config, newFakeTokenSource("foo"))
	require.NoError(t, err)
	require.NoError(t, createOnce(t, s))
	assert.Len(t, received(), 1)
}

func TestHTTPSSourceCAFile(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var certificate atomic.Pointer[tls.Certificate]
		newCertificate := func() []byte {
			certPEM, keyPEM, err := testcerts.GenerateCerts("localhost")
			require.NoError(t, err)
			cert, err := tls.X509KeyPair(certPEM, keyPEM)
			require.NoError(t, err)
			certificate.Store(&cert)
			return certPEM
		}
		ca := newCertificate()
		srv := httptest.NewTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost {
				w.WriteHeader(http.StatusAccepted)
			}
			_ = json.NewEncoder(w).Encode(sourceBundle("remote-1", apisv1.SupportBundleStatusCollected, ""))
		}))
		srv.TLS = &tls.Config{GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return certificate.Load(), nil }}
		caFile := filepath.Join(t.TempDir(), "ca.crt")
		config := &serverconfig.SupportBundleHTTPSSource{URL: "https://localhost/api/v1", CAFile: caFile, ServerName: "localhost"}
		s, err := newHTTPSSource(testr.New(t), "foo", config, newFakeTokenSource("foo"))
		require.NoError(t, err, "an absent CA must not prevent backend startup")
		// Use the server's in-memory TLS listener, but let the source transport perform
		// the TLS handshake with its own verification settings.
		dialTLS := srv.Client().Transport.(*http.Transport).DialTLSContext
		s.transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
			conn, err := dialTLS(ctx, network, address)
			if err != nil {
				return nil, err
			}
			return conn.(*tls.Conn).NetConn(), nil
		}
		unavailable := s.connect(testCollection)
		require.ErrorContains(t, createOnce(t, s), "CA not available: caFile "+caFile)
		for _, invalid := range []string{"", "invalid PEM"} {
			require.NoError(t, os.WriteFile(caFile, []byte(invalid), 0o600))
			_, err := newHTTPSSource(testr.New(t), "foo", config, newFakeTokenSource("foo"))
			require.NoError(t, err, "an invalid CA file must not prevent backend startup")
			err = createOnce(t, s)
			require.ErrorContains(t, err, "CA not available: caFile "+caFile)
			require.ErrorContains(t, err, "no valid PEM certificate")
		}

		require.NoError(t, os.WriteFile(caFile, ca, 0o600))
		require.NoError(t, createOnce(t, s))
		first := s.connect(testCollection)
		assert.Same(t, first.client.Transport, s.connect(testCollection).client.Transport, "unchanged bytes reuse the transport")
		firstTransport := first.client.Transport.(*http.Transport)
		assert.Equal(t, uint16(tls.VersionTLS12), firstTransport.TLSClientConfig.MinVersion)
		assert.Equal(t, "localhost", firstTransport.TLSClientConfig.ServerName)
		p := &protocolClient{conn: unavailable, maxBytes: 1024}
		_, _, err = p.create(t.Context(), &apisv1.SupportBundleRequest{})
		require.ErrorContains(t, err, "CA not available", "a collection keeps its initial transport")

		oldCert := certificate.Load()
		require.NoError(t, os.WriteFile(caFile, newCertificate(), 0o600))
		first.client.CloseIdleConnections()
		// Concurrent collections must all see the same newly loaded CA.
		results := make(chan error, 8)
		for range cap(results) {
			go func() {
				p := &protocolClient{conn: s.connect(testCollection), maxBytes: 1024}
				_, _, err := p.create(t.Context(), &apisv1.SupportBundleRequest{})
				results <- err
			}()
		}
		for range cap(results) {
			require.NoError(t, <-results)
		}
		second := s.connect(testCollection)
		assert.NotSame(t, first.client.Transport, second.client.Transport)
		p = &protocolClient{conn: first, maxBytes: 1024}
		_, _, err = p.status(t.Context(), "remote-1")
		require.ErrorContains(t, err, "certificate", "an existing collection must retain the old CA")

		require.NoError(t, os.Remove(caFile))
		require.NoError(t, createOnce(t, s), "a removed file keeps the last valid CA")
		for _, invalid := range []string{"", "invalid PEM"} {
			require.NoError(t, os.WriteFile(caFile, []byte(invalid), 0o600))
			require.NoError(t, createOnce(t, s), "an invalid replacement keeps the last valid CA")
			assert.Same(t, second.client.Transport, s.connect(testCollection).client.Transport)
		}

		certificate.Store(oldCert)
		second.client.CloseIdleConnections()
		require.ErrorContains(t, createOnce(t, s), "certificate", "the new CA must not trust the old certificate")
		_, _, err = p.status(t.Context(), "remote-1")
		require.NoError(t, err, "the first collection still trusts its original CA")
	})
}

func TestHTTPSSourceInvalidCAData(t *testing.T) {
	_, err := newHTTPSSource(testr.New(t), "foo", &serverconfig.SupportBundleHTTPSSource{
		URL: "https://foo.example.com", CAData: "invalid PEM",
	}, newFakeTokenSource("foo"))
	require.ErrorContains(t, err, "caData holds no valid PEM certificate")
}

func TestHTTPSSourceServerName(t *testing.T) {
	srv, received := newTLSSourceServer(t)
	config := httpsConfig(srv)
	// The httptest certificate is valid for example.com as well as for 127.0.0.1.
	config.ServerName = "example.com"
	s, err := newHTTPSSource(testr.New(t), "foo", config, newFakeTokenSource("foo"))
	require.NoError(t, err)
	require.NoError(t, createOnce(t, s))
	require.Len(t, received(), 1)
	assert.Equal(t, "example.com", received()[0].serverName)
}

// A source that labels its .tar.gz with Content-Encoding: gzip, as a file server may, must have its
// tarball stored as returned, not transparently decompressed by the transport.
func TestHTTPSSourceDownloadIsNotDecompressed(t *testing.T) {
	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	_, err := gz.Write([]byte("not really a tarball"))
	require.NoError(t, err)
	require.NoError(t, gz.Close())
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		_, _ = w.Write(compressed.Bytes())
	}))
	t.Cleanup(srv.Close)

	s, err := newHTTPSSource(testr.New(t), "foo", httpsConfig(srv), newFakeTokenSource("foo"))
	require.NoError(t, err)
	p := &protocolClient{conn: s.connect(testCollection), maxBytes: 1024}
	var downloaded bytes.Buffer
	_, err = p.download(t.Context(), "remote-1", &downloaded)
	require.NoError(t, err)
	assert.Equal(t, compressed.Bytes(), downloaded.Bytes())
}
