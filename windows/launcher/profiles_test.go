package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateProfileURL(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		wantURL string
		wantID  string
		wantErr bool
	}{
		{
			name:    "primary loopback without trailing slash",
			input:   "http://127.0.0.1:3780",
			wantURL: "http://127.0.0.1:3780/",
			wantID:  "personal",
		},
		{
			name:    "loopback on alternate port",
			input:   "http://127.0.0.1:4780/",
			wantURL: "http://127.0.0.1:4780/",
			wantID:  "personal-4780",
		},
		{
			name:    "named profile subdomain",
			input:   "http://work.threebot.localhost:4780",
			wantURL: "http://work.threebot.localhost:4780/",
			wantID:  "work",
		},
		{
			name:    "uppercase host normalized to lowercase",
			input:   "http://My-Lab_2.threebot.localhost:4781/",
			wantURL: "http://my-lab_2.threebot.localhost:4781/",
			wantID:  "my-lab_2",
		},
		{
			name:    "empty url",
			input:   "   ",
			wantErr: true,
		},
		{
			name:    "https rejected",
			input:   "https://work.threebot.localhost:4780/",
			wantErr: true,
		},
		{
			name:    "missing port rejected",
			input:   "http://work.threebot.localhost/",
			wantErr: true,
		},
		{
			name:    "out of range port rejected",
			input:   "http://work.threebot.localhost:70000/",
			wantErr: true,
		},
		{
			name:    "external host rejected",
			input:   "http://example.com:4780/",
			wantErr: true,
		},
		{
			name:    "nested subdomain rejected",
			input:   "http://a.b.threebot.localhost:4780/",
			wantErr: true,
		},
		{
			name:    "leading hyphen in profile id rejected",
			input:   "http://-bad.threebot.localhost:4780/",
			wantErr: true,
		},
		{
			name:    "non-root path rejected",
			input:   "http://work.threebot.localhost:4780/chat",
			wantErr: true,
		},
		{
			name:    "query string rejected",
			input:   "http://work.threebot.localhost:4780/?token=123",
			wantErr: true,
		},
		{
			name:    "userinfo rejected",
			input:   "http://user@work.threebot.localhost:4780/",
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotURL, gotID, err := validateProfileURL(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %q, got url=%q id=%q", tc.input, gotURL, gotID)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error for %q: %v", tc.input, err)
			}
			if gotURL != tc.wantURL {
				t.Fatalf("url mismatch: got %q, want %q", gotURL, tc.wantURL)
			}
			if gotID != tc.wantID {
				t.Fatalf("id mismatch: got %q, want %q", gotID, tc.wantID)
			}
		})
	}
}

func TestExtractProfileID(t *testing.T) {
	id, err := extractProfileID("http://research.threebot.localhost:4782/")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if id != "research" {
		t.Fatalf("got %q, want %q", id, "research")
	}
	if _, err := extractProfileID("https://evil.example.com:4782/"); err == nil {
		t.Fatal("expected error for non-profile URL")
	}
}

func TestProfileDataDir(t *testing.T) {
	home := filepath.Join(t.TempDir(), "threebot-home")

	if got, want := profileDataDir(home, ""), filepath.Join(home, "browser"); got != want {
		t.Fatalf("default data dir: got %q, want %q", got, want)
	}
	if got, want := profileDataDir(home, "work"), filepath.Join(home, "webview2-work"); got != want {
		t.Fatalf("profile data dir: got %q, want %q", got, want)
	}
	if got, want := profileDataDir(home, "personal"), filepath.Join(home, "webview2-personal"); got != want {
		t.Fatalf("personal data dir: got %q, want %q", got, want)
	}
	sanitized := profileDataDir(home, "../evil")
	if filepath.Dir(sanitized) != home || !strings.HasPrefix(filepath.Base(sanitized), "webview2-") {
		t.Fatalf("sanitized data dir escaped home: %q", sanitized)
	}
}

func TestProfileWindowTitle(t *testing.T) {
	if got := profileWindowTitle("Research", "research"); got != "Threebot — Research" {
		t.Fatalf("got %q, want %q", got, "Threebot — Research")
	}
	if got := profileWindowTitle("", "work"); got != "Threebot — work" {
		t.Fatalf("got %q, want %q", got, "Threebot — work")
	}
	if got := profileWindowTitle("", ""); got != "Threebot" {
		t.Fatalf("got %q, want %q", got, "Threebot")
	}
}

func TestFetchProfilesAndFormat(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/profiles" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"current":"personal","entries":[{"id":"personal","name":"Personal","url":"http://127.0.0.1:3780"},{"id":"work","name":"Work","url":"http://work.threebot.localhost:4780"},{"id":"old","name":"Old","url":"http://old.threebot.localhost:4781","archived":true}]}`))
	}))
	defer srv.Close()

	dir, err := fetchProfiles(srv.URL, srv.Client())
	if err != nil {
		t.Fatalf("fetchProfiles failed: %v", err)
	}
	if dir == nil || len(dir.Entries) != 3 {
		t.Fatalf("unexpected directory: %+v", dir)
	}
	formatted := formatProfilesList(dir)
	for _, want := range []string{
		"Personal (personal): http://127.0.0.1:3780",
		"Work (work): http://work.threebot.localhost:4780",
		"Old (old): http://old.threebot.localhost:4781 [archived]",
	} {
		if !strings.Contains(formatted, want) {
			t.Fatalf("formatted output missing %q:\n%s", want, formatted)
		}
	}

	nullSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("null"))
	}))
	defer nullSrv.Close()

	nullDir, err := fetchProfiles(nullSrv.URL, nullSrv.Client())
	if err != nil {
		t.Fatalf("fetchProfiles null failed: %v", err)
	}
	if nullDir != nil {
		t.Fatalf("expected nil directory for null JSON, got %+v", nullDir)
	}
	if got := formatProfilesList(nullDir); !strings.Contains(got, "No profiles available") {
		t.Fatalf("unexpected empty message: %q", got)
	}
}

func TestFetchProfilesUnauthorized(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	defer srv.Close()

	dir, err := fetchProfiles(srv.URL, srv.Client())
	if err == nil {
		t.Fatalf("expected error on 401 Unauthorized, got dir=%+v", dir)
	}
	const want = "Threebot requires sign-in (local password enabled); open Threebot in the app to view profiles"
	if err.Error() != want {
		t.Fatalf("unexpected error: got %q, want %q", err.Error(), want)
	}
}
